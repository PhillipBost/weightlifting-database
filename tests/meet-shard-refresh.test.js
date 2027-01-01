'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { drainMeetShardQueue, startMeetShardRetryPoll } = require('../scripts/production/lib/meet-shard-refresh');

// In-memory client double shared between competing drains. No database or
// shard output is used. Each enqueue replaces the simulated tuple version.
function queue() {
    const entries = new Map();
    const locks = new Set();
    const commands = [];
    let revision = 0;
    const pool = {
        now: 0, entries, locks, commands,
        enqueue(id = '7537') {
            entries.set(id, { federation: 'usaw', meet_id: id, attempt_count: 0, next: pool.now,
                revision: String(++revision), tuple: '(0,' + revision + ')' });
        },
        async query(sql) {
            assert.match(sql, /failed_at IS NULL AND next_attempt_at <= statement_timestamp\(\)/);
            assert.match(sql, /LIMIT 100/);
            return { rows: [...entries.values()].filter(row => !row.failed && row.next <= pool.now).slice(0, 100) };
        },
        async connect() {
            let held;
            let apply;
            let aborted = false;
            return {
                abortBuild() { aborted = true; },
                async query(statement, args = []) {
                    const sql = statement.trim();
                    commands.push(sql);
                    if (sql.startsWith('ROLLBACK')) aborted = false;
                    if (aborted) throw new Error('transaction aborted');
                    if (sql === 'BEGIN' || sql.includes('SAVEPOINT')) return {};
                    if (sql === 'COMMIT' || sql === 'ROLLBACK') {
                        if (sql === 'COMMIT' && apply) apply();
                        if (held) locks.delete(held);
                        held = apply = undefined;
                        return { command: sql };
                    }
                    const [, id, version, tuple, error, delay] = args;
                    if (sql.includes('pg_try_advisory_xact_lock')) {
                        if (locks.has(id)) return { rows: [{ acquired: false }] };
                        locks.add(id);
                        held = id;
                        return { rows: [{ acquired: true }] };
                    }
                    assert.equal(held, id);
                    const row = entries.get(id);
                    if (sql.startsWith('SELECT')) {
                        assert.match(sql, /failed_at IS NULL AND next_attempt_at <= statement_timestamp\(\)/);
                        return { rows: row && !row.failed && row.next <= pool.now ? [{ ...row }] : [] };
                    }
                    assert.match(sql, /xmin::text = \$3 AND ctid::text = \$4/);
                    if (!row || row.revision !== version || row.tuple !== tuple) return { rowCount: 0 };
                    if (sql.startsWith('DELETE')) {
                        apply = () => entries.delete(id);
                    } else {
                        assert.match(sql, /^UPDATE public.meet_shard_queue/);
                        assert.match(sql, /attempt_count = attempt_count \+ 1/);
                        assert.match(sql, /failed_at = CASE WHEN \$6::integer IS NULL/);
                        assert.doesNotMatch(sql, /enqueued_at\s*=/);
                        if (pool.failRecording) throw new Error('cannot persist retry');
                        apply = () => Object.assign(row, {
                            attempt_count: row.attempt_count + 1, failed: delay === null,
                            next: delay === null ? null : pool.now + delay, error
                        });
                    }
                    return { rowCount: 1 };
                },
                release() { assert.equal(held, undefined); }
            };
        }
    };
    pool.enqueue();
    return pool;
}

const drain = (pool, build) => drainMeetShardQueue(pool, '[TEST]', build);
const success = async () => ({ success: true, result_count: 267 });

test('five delayed retries, then manual review until a fresh enqueue', async () => {
    const pool = queue();
    let attempts = 0;
    const failure = async () => {
        attempts++;
        return { success: false, error: 'build failed' };
    };
    for (const delay of [60, 300, 900, 3600, 21600]) {
        const outcome = await drain(pool, failure);
        assert.equal(outcome.scheduled, 1);
        const row = pool.entries.get('7537');
        assert.equal(row.next, pool.now + delay);
        assert.equal(row.attempt_count, attempts);
        assert.equal(row.error, 'build failed');
        pool.now = row.next - 1;
        assert.equal((await drain(pool, failure)).scheduled, 0);
        pool.now++;
    }
    assert.equal((await drain(pool, failure)).exhausted, 1);
    assert.equal(pool.entries.get('7537').failed, true);
    pool.now += 86400;
    assert.equal((await drain(pool, success)).drained, 0);
    assert.equal(attempts, 6);
    assert.ok(!pool.commands.some(sql => sql.startsWith('DELETE')));
    pool.enqueue();
    assert.equal((await drain(pool, success)).drained, 1);
    assert.equal(pool.entries.size, 0);
});

test('thrown and caught database errors recover through savepoints and allow other work', async () => {
    const pool = queue();
    pool.enqueue('2');
    pool.enqueue('3');
    const result = await drain(pool, async ({ meet_id }, client) => {
        if (meet_id === '3') return success();
        client.abortBuild();
        if (meet_id === '2') throw new Error('broken query');
        return { success: false, error: 'read failure' };
    });
    assert.equal(result.scheduled, 2);
    assert.equal(result.drained, 1);
    assert.equal(pool.entries.get('2').error, 'broken query');
    assert.equal(pool.commands.filter(sql => sql === 'ROLLBACK TO SAVEPOINT meet_build').length, 2);
    pool.now += 60;
    assert.equal((await drain(pool, success)).drained, 2);
});

test('a new version survives both stale success and stale failure', async () => {
    for (const ok of [true, false]) {
        const pool = queue();
        const outcome = await drain(pool, async () => {
            pool.enqueue();
            return { success: ok };
        });
        assert.equal(outcome.superseded, 1);
        assert.equal(pool.entries.get('7537').attempt_count, 0);
        assert.equal((await drain(pool, success)).drained, 1);
    }
});

test('competing workers skip a busy meet and still build other meets', async () => {
    const pool = queue();
    const built = [];
    let second;
    const first = await drain(pool, async ({ meet_id }) => {
        built.push(meet_id);
        pool.enqueue('2');
        second = await drain(pool, async item => {
            built.push(item.meet_id);
            return success();
        });
        return success();
    });
    assert.equal(first.drained, 1);
    assert.equal(second.busy, 1);
    assert.equal(second.drained, 1);
    assert.deepEqual(built, ['7537', '2']);
    assert.equal(pool.locks.size, 0);
});

test('a full batch of busy keys makes no builds and exits without spinning', async () => {
    const pool = queue();
    for (let i = 0; i < 99; i++) pool.enqueue(String(i));
    for (const key of pool.entries.keys()) pool.locks.add(key);
    const result = await drain(pool, success);
    assert.equal(result.busy, 100);
    assert.equal(pool.entries.size, 100);
});

test('failed retry persistence rolls back and leaves the original work recoverable', async () => {
    const pool = queue();
    pool.failRecording = true;
    await assert.rejects(drain(pool, async () => null), /cannot persist retry/);
    assert.equal(pool.commands.at(-1), 'ROLLBACK');
    assert.equal(pool.entries.get('7537').attempt_count, 0);
    assert.equal(pool.locks.size, 0);
    assert.equal((await drain(pool, success)).drained, 1);
});

test('missing table and missing retry columns never fall back to unconditional deletion', async () => {
    const unavailable = code => ({ query: async () => { throw Object.assign(new Error('schema'), { code }); } });
    assert.equal((await drain(unavailable('42P01'), success)).missingTable, true);
    await assert.rejects(drain(unavailable('42703'), success), /schema/);
});

test('polling uses a nonblocking 30-second timer and invokes the guarded drain', t => {
    let called = false;
    let unref = false;
    const timer = { unref() { unref = true; } };
    t.mock.method(global, 'setInterval', (callback, delay) => {
        assert.equal(delay, 30000);
        callback();
        return timer;
    });
    assert.equal(startMeetShardRetryPoll(() => { called = true; }), timer);
    assert.ok(called && unref);
});

test('migration resets all retry fields only on fresh enqueue updates', () => {
    const sql = readFileSync(resolve(__dirname, '../migrations/add_meet_shard_retry_support.sql'), 'utf8');
    assert.match(sql, /BEFORE UPDATE OF enqueued_at ON public.meet_shard_queue/);
    assert.match(sql, /NEW.attempt_count := 0/);
    assert.match(sql, /NEW.next_attempt_at := clock_timestamp\(\)/);
    for (const field of ['failed_at', 'last_attempt_at', 'last_error']) {
        assert.ok(sql.includes('NEW.' + field + ' := NULL'));
    }
});
