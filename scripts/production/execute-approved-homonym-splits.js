#!/usr/bin/env node
/**
 * PRODUCTION: Execute Approved Homonym Splits
 *
 * Consumes approved review items from public.admin_review_queue (category = 'homonym_split', status = 'APPROVED'),
 * executing the triage split plan:
 *   1. Identifies or provisions distinct public.usaw_lifters records for Persons 1..N.
 *   2. Reassigns confirmed scorecards from splits[i].competitions to the designated lifter_id.
 *   3. Reassigns triaged scorecards from unidentifiedCompetitions based on assigned_membership / assigned_to.
 *   4. Enqueues all involved lifter_ids into public.athlete_shard_queue to trigger static shard regeneration.
 *   5. Finalizes the queue record status to 'RESOLVED' with comprehensive execution metrics.
 *
 * Usage:
 *   node scripts/production/execute-approved-homonym-splits.js [--dry-run] [--queue-id=<id>] [--limit=<n>]
 */

require('dotenv').config();
const minimist = require('minimist');
const { createClient } = require('@supabase/supabase-js');
const { enqueueMeetShards } = require('./lib/meet-shard-refresh');

const args = minimist(process.argv.slice(2), { string: ['queue-id'] });
const isDryRun = args['dry-run'] === true || args.d === true;
const targetQueueId = args['queue-id'] ? String(args['queue-id']).trim() : null;
const batchLimit = args.limit ? parseInt(args.limit, 10) : 50;

const supabaseUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseKey) {
    console.error('❌ Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.');
    process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseKey);

/**
 * Clean athlete name by stripping synthetic "(Person X)" tags if present
 */
function sanitizeAthleteName(rawName) {
    if (!rawName) return '';
    return rawName.replace(/\s*\(Person\s*\d+\)\s*$/i, '').trim();
}

const NUMERIC_COMPARISON_FIELDS = new Set([
    'meet_id',
    'body_weight_kg',
    'snatch_lift_1',
    'snatch_lift_2',
    'snatch_lift_3',
    'best_snatch',
    'cj_lift_1',
    'cj_lift_2',
    'cj_lift_3',
    'best_cj',
    'total'
]);

const PERFORMANCE_COMPARISON_FIELDS = [
    'meet_id',
    'date',
    'age_category',
    'weight_class',
    'body_weight_kg',
    'snatch_lift_1',
    'snatch_lift_2',
    'snatch_lift_3',
    'best_snatch',
    'cj_lift_1',
    'cj_lift_2',
    'cj_lift_3',
    'best_cj',
    'total'
];

const PERFORMANCE_SELECT_COLUMNS = [
    'result_id',
    'lifter_id',
    'meet_id',
    'meet_name',
    'date',
    'age_category',
    'weight_class',
    'lifter_name',
    'body_weight_kg',
    'snatch_lift_1',
    'snatch_lift_2',
    'snatch_lift_3',
    'best_snatch',
    'cj_lift_1',
    'cj_lift_2',
    'cj_lift_3',
    'best_cj',
    'total',
    'created_at'
].join(', ');

/**
 * Detect PostgreSQL unique constraint violation on meet_results_unique_performance_key
 */
function isUniquePerformanceCollision(error) {
    if (!error) return false;
    const code = String(error.code || '');
    const msg = String(error.message || '');
    return code === '23505' || msg.includes('meet_results_unique_performance_key');
}

/**
 * Normalize scorecard field values for deterministic duplicate comparison
 */
function normalizeComparableValue(field, value) {
    if (value === null || value === undefined) return null;
    const str = String(value).trim();
    if (str === '') return null;

    if (NUMERIC_COMPARISON_FIELDS.has(field)) {
        const num = Number(str);
        if (!Number.isNaN(num)) return num;
    }

    if (field === 'weight_class' || field === 'age_category') {
        return str.replace(/\s+/g, ' ').toLowerCase();
    }

    return str;
}

/**
 * Compare two usaw_meet_results rows across all core competition performance fields
 */
function comparePerformanceRows(sourceRow, targetRow) {
    const diffs = [];
    for (const field of PERFORMANCE_COMPARISON_FIELDS) {
        const sourceVal = normalizeComparableValue(field, sourceRow?.[field]);
        const targetVal = normalizeComparableValue(field, targetRow?.[field]);
        if (sourceVal !== targetVal) {
            diffs.push({
                field,
                donor: sourceRow?.[field] ?? null,
                target: targetRow?.[field] ?? null
            });
        }
    }
    return {
        isExactDuplicate: diffs.length === 0,
        diffs
    };
}

/**
 * Build a compact audit snapshot of a deleted redundant scorecard row
 */
function buildDeletedRowSnapshot(row) {
    return {
        body_weight_kg: row.body_weight_kg ?? null,
        snatch_lift_1: row.snatch_lift_1 ?? null,
        snatch_lift_2: row.snatch_lift_2 ?? null,
        snatch_lift_3: row.snatch_lift_3 ?? null,
        best_snatch: row.best_snatch ?? null,
        cj_lift_1: row.cj_lift_1 ?? null,
        cj_lift_2: row.cj_lift_2 ?? null,
        cj_lift_3: row.cj_lift_3 ?? null,
        best_cj: row.best_cj ?? null,
        total: row.total ?? null,
        created_at: row.created_at ?? null
    };
}

/**
 * Check whether two rows share the same meet/date/weight_class/age_category performance key
 */
function sharesPerformanceKey(sourceRow, targetRow) {
    return (
        normalizeComparableValue('meet_id', sourceRow?.meet_id) === normalizeComparableValue('meet_id', targetRow?.meet_id) &&
        normalizeComparableValue('date', sourceRow?.date) === normalizeComparableValue('date', targetRow?.date) &&
        normalizeComparableValue('weight_class', sourceRow?.weight_class) === normalizeComparableValue('weight_class', targetRow?.weight_class) &&
        normalizeComparableValue('age_category', sourceRow?.age_category) === normalizeComparableValue('age_category', targetRow?.age_category)
    );
}

/**
 * Format a descriptive collision error message when donor and target scorecards differ
 */
function formatCollisionError(move, sourceRow, candidateRows) {
    const base = `Performance key collision reassigning result_id ${move.result_id} (lifter_id ${move.from_lifter_id} -> ${move.to_lifter_id}, meet_id ${sourceRow.meet_id}, date ${sourceRow.date || 'N/A'}, weight_class ${sourceRow.weight_class || 'N/A'})`;
    if (!candidateRows || candidateRows.length === 0) {
        return `${base}: unique constraint meet_results_unique_performance_key triggered, but no matching row was found on target lifter_id ${move.to_lifter_id} for meet_id ${sourceRow.meet_id}.`;
    }

    const details = candidateRows.map(targetRow => {
        const { diffs } = comparePerformanceRows(sourceRow, targetRow);
        const diffSummary = diffs
            .map(d => `${d.field}: donor=${JSON.stringify(d.donor)} vs target=${JSON.stringify(d.target)}`)
            .join(', ');
        return `target result_id ${targetRow.result_id} differs on [${diffSummary}]`;
    }).join('; ');

    return `${base}: existing target row(s) are NOT identical (${details}). Refusing automatic deduplication; manual review required.`;
}

/**
 * Inspect a potential or actual meet_results_unique_performance_key collision for a single move
 */
async function inspectPerformanceCollision(client, move) {
    const { data: sourceRow, error: srcErr } = await client
        .from('usaw_meet_results')
        .select(PERFORMANCE_SELECT_COLUMNS)
        .eq('result_id', move.result_id)
        .maybeSingle();

    if (srcErr) {
        throw new Error(`Failed to inspect donor result_id ${move.result_id} after collision: ${srcErr.message}`);
    }
    if (!sourceRow) {
        return { status: 'missing_source', sourceRow: null, exactMatch: null, conflictingRows: [] };
    }

    const { data: targetRows, error: tgtErr } = await client
        .from('usaw_meet_results')
        .select(PERFORMANCE_SELECT_COLUMNS)
        .eq('lifter_id', move.to_lifter_id)
        .eq('meet_id', sourceRow.meet_id);

    if (tgtErr) {
        throw new Error(`Failed to inspect target lifter_id ${move.to_lifter_id} for meet_id ${sourceRow.meet_id} after collision: ${tgtErr.message}`);
    }

    const candidates = targetRows || [];
    const exactMatch = candidates.find(row => comparePerformanceRows(sourceRow, row).isExactDuplicate) || null;
    if (exactMatch) {
        return { status: 'exact_duplicate', sourceRow, exactMatch, conflictingRows: [] };
    }

    const keyMatches = candidates.filter(row => sharesPerformanceKey(sourceRow, row));
    const conflictingRows = keyMatches.length > 0 ? keyMatches : candidates;

    return {
        status: conflictingRows.length > 0 ? 'differs' : 'no_collision',
        sourceRow,
        exactMatch: null,
        conflictingRows
    };
}

/**
 * Execute (or simulate in dry-run) a single result_id reassignment with safe
 * meet_results_unique_performance_key collision handling.
 */
async function applyResultReassignment(db, move, { dryRun }) {
    if (!move.result_id || !move.to_lifter_id || Number(move.from_lifter_id) === Number(move.to_lifter_id)) {
        return { outcome: 'skipped', meetId: move.meet_id || null, collisionRecord: null };
    }

    if (dryRun) {
        const inspection = await inspectPerformanceCollision(db, move);
        if (inspection.status === 'exact_duplicate') {
            const { sourceRow, exactMatch } = inspection;
            const collisionRecord = {
                action: 'would_delete_exact_duplicate',
                deleted_result_id: sourceRow.result_id,
                retained_result_id: exactMatch.result_id,
                from_lifter_id: move.from_lifter_id ?? sourceRow.lifter_id,
                to_lifter_id: move.to_lifter_id,
                meet_id: sourceRow.meet_id,
                meet_name: sourceRow.meet_name || move.meet_name || null,
                date: sourceRow.date || null,
                age_category: sourceRow.age_category || null,
                weight_class: sourceRow.weight_class || null,
                deleted_row_snapshot: buildDeletedRowSnapshot(sourceRow)
            };
            console.log(`  🧹 [DRY RUN] Would delete exact duplicate result_id ${sourceRow.result_id} (lifter_id ${sourceRow.lifter_id}) — identical performance already retained on lifter_id ${move.to_lifter_id} as result_id ${exactMatch.result_id}.`);
            return { outcome: 'deduplicated', meetId: sourceRow.meet_id || move.meet_id || null, collisionRecord };
        }
        if (inspection.status === 'differs' && inspection.conflictingRows.some(r => sharesPerformanceKey(inspection.sourceRow, r))) {
            const keyConflicts = inspection.conflictingRows.filter(r => sharesPerformanceKey(inspection.sourceRow, r));
            throw new Error(formatCollisionError(move, inspection.sourceRow, keyConflicts));
        }

        console.log(`  🎯 [DRY RUN] Would reassign result_id ${move.result_id} (Meet ${move.meet_id}, "${move.meet_name || 'N/A'}"): lifter_id ${move.from_lifter_id} -> ${move.to_lifter_id}`);
        return { outcome: 'moved', meetId: move.meet_id || null, collisionRecord: null };
    }

    let upd = db
        .from('usaw_meet_results')
        .update({
            lifter_id: move.to_lifter_id,
            updated_at: new Date().toISOString()
        })
        .eq('result_id', move.result_id);

    if (move.from_lifter_id != null) {
        upd = upd.eq('lifter_id', move.from_lifter_id);
    }

    const { data: updatedRows, error: updErr } = await upd.select('result_id');
    if (updErr) {
        if (!isUniquePerformanceCollision(updErr)) {
            throw new Error(`Failed to reassign result_id ${move.result_id} to lifter_id ${move.to_lifter_id}: ${updErr.message}`);
        }

        const inspection = await inspectPerformanceCollision(db, move);
        if (inspection.status === 'exact_duplicate') {
            const { sourceRow, exactMatch } = inspection;
            let delQuery = db
                .from('usaw_meet_results')
                .delete()
                .eq('result_id', move.result_id);

            if (move.from_lifter_id != null) {
                delQuery = delQuery.eq('lifter_id', move.from_lifter_id);
            }

            const { data: deletedRows, error: delErr } = await delQuery.select('result_id');
            if (delErr) {
                throw new Error(`Failed to delete exact duplicate result_id ${move.result_id} after collision with result_id ${exactMatch.result_id}: ${delErr.message}`);
            }
            if (!deletedRows || deletedRows.length === 0) {
                throw new Error(`Expected to delete exact duplicate result_id ${move.result_id} on lifter_id ${move.from_lifter_id}, but 0 rows were deleted.`);
            }

            const collisionRecord = {
                action: 'deleted_exact_duplicate',
                deleted_result_id: sourceRow.result_id,
                retained_result_id: exactMatch.result_id,
                from_lifter_id: move.from_lifter_id ?? sourceRow.lifter_id,
                to_lifter_id: move.to_lifter_id,
                meet_id: sourceRow.meet_id,
                meet_name: sourceRow.meet_name || move.meet_name || null,
                date: sourceRow.date || null,
                age_category: sourceRow.age_category || null,
                weight_class: sourceRow.weight_class || null,
                deleted_row_snapshot: buildDeletedRowSnapshot(sourceRow)
            };
            console.log(`  🧹 Deleted exact duplicate result_id ${sourceRow.result_id} (lifter_id ${sourceRow.lifter_id}); identical performance retained on lifter_id ${move.to_lifter_id} as result_id ${exactMatch.result_id}.`);
            return { outcome: 'deduplicated', meetId: sourceRow.meet_id || move.meet_id || null, collisionRecord };
        }

        if (inspection.status === 'missing_source') {
            throw new Error(`Collision reported reassigning result_id ${move.result_id} to lifter_id ${move.to_lifter_id}, but donor result_id ${move.result_id} could not be found for verification.`);
        }

        throw new Error(formatCollisionError(move, inspection.sourceRow, inspection.conflictingRows));
    }

    const updatedCount = updatedRows ? updatedRows.length : 0;
    if (updatedCount > 0) {
        console.log(`  🎯 Reassigned result_id ${move.result_id} (Meet ${move.meet_id}): lifter_id ${move.from_lifter_id} -> ${move.to_lifter_id}`);
        return { outcome: 'moved', meetId: move.meet_id || null, collisionRecord: null };
    }

    console.log(`  ℹ️  Result #${move.result_id} already attributed to lifter_id ${move.to_lifter_id} (or moved earlier); 0 rows changed.`);
    return { outcome: 'skipped', meetId: null, collisionRecord: null };
}

/**
 * Normalize whitespace and casing for safe athlete_name comparisons
 */
function normalizeAthleteName(name) {
    return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Fetch a single public.usaw_lifters row by lifter_id (returns null if mock omits select)
 */
async function fetchUsawLifterById(db, lifterId) {
    if (!lifterId || typeof lifterId !== 'number') return null;
    const tableApi = db.from('usaw_lifters');
    if (!tableApi || typeof tableApi.select !== 'function') return null;
    const { data, error } = await tableApi
        .select('lifter_id, athlete_name, membership_number, internal_id')
        .eq('lifter_id', lifterId)
        .maybeSingle();
    if (error) {
        throw new Error(`Failed to fetch usaw_lifters.lifter_id=${lifterId}: ${error.message}`);
    }
    return data || null;
}

/**
 * Check whether another usaw_lifters row with a distinct non-null internal_id already owns memNum
 */
async function findCrossInternalIdMembershipCollision(db, memNum, excludeLifterId, expectedInternalId = null) {
    if (!memNum) return null;
    const tableApi = db.from('usaw_lifters');
    if (!tableApi || typeof tableApi.select !== 'function') return null;

    let query = tableApi
        .select('lifter_id, athlete_name, membership_number, internal_id')
        .eq('membership_number', memNum);

    if (excludeLifterId != null && typeof excludeLifterId === 'number') {
        query = query.neq('lifter_id', excludeLifterId);
    }

    const { data, error } = await query;
    if (error) {
        throw new Error(`Failed to check membership_number=${memNum} collisions in usaw_lifters: ${error.message}`);
    }

    const rows = data || [];
    for (const row of rows) {
        const rowInt = row.internal_id != null ? Number(row.internal_id) : null;
        const expInt = expectedInternalId != null ? Number(expectedInternalId) : null;
        if (rowInt != null && expInt != null && rowInt === expInt) {
            continue;
        }
        return row;
    }
    return null;
}

/**
 * Resolve an existing usaw_lifters row for a split person using strict identity precedence:
 *   1. Explicit person.lifter_id
 *   2. Exact person.internal_id
 *   3. Exact membership_number (matching athlete_name and never conflicting on internal_id)
 *   4. For Person 1 only, fallback to collapsedLifterId / donorLifterId ONLY when compatible
 */
async function resolveSplitPersonLifterId(db, {
    person,
    splitIndex,
    originalAthleteName,
    collapsedLifterId,
    donorLifterId
}) {
    const memNum = person.membershipNumber ? String(person.membershipNumber).trim() : null;
    const personInternalId = (person.internal_id != null && String(person.internal_id).trim() !== '')
        ? Number(person.internal_id)
        : null;
    const targetNormName = normalizeAthleteName(originalAthleteName);

    if (person.lifter_id) {
        return { targetId: Number(person.lifter_id), resolvedBy: 'explicit_lifter_id', personInternalId, memNum };
    }

    const tableApi = db.from('usaw_lifters');
    const canSelect = Boolean(tableApi && typeof tableApi.select === 'function');

    // Priority 2: Match strictly by Sport80 internal_id
    if (canSelect && personInternalId != null && Number.isFinite(personInternalId)) {
        const { data: intRows, error: intErr } = await db
            .from('usaw_lifters')
            .select('lifter_id, athlete_name, membership_number, internal_id')
            .eq('internal_id', personInternalId)
            .order('lifter_id', { ascending: true })
            .limit(5);

        if (intErr) {
            throw new Error(`Failed to look up usaw_lifters by internal_id=${personInternalId}: ${intErr.message}`);
        }
        if (intRows && intRows.length > 0) {
            const nameMatched = intRows.find(r => normalizeAthleteName(r.athlete_name) === targetNormName) || intRows[0];
            return { targetId: nameMatched.lifter_id, resolvedBy: 'internal_id', personInternalId, memNum };
        }
    }

    // Priority 3: Match by membership_number (preferring matching athlete_name and compatible internal_id)
    if (canSelect && memNum) {
        const { data: memRows, error: memErr } = await db
            .from('usaw_lifters')
            .select('lifter_id, athlete_name, membership_number, internal_id')
            .eq('membership_number', memNum)
            .order('lifter_id', { ascending: true });

        if (memErr) {
            throw new Error(`Failed to look up usaw_lifters by membership_number=${memNum}: ${memErr.message}`);
        }

        const compatibleRows = (memRows || []).filter(r => {
            if (personInternalId != null && r.internal_id != null && Number(r.internal_id) !== personInternalId) {
                return false;
            }
            return true;
        });

        const exactNameMatch = compatibleRows.find(r => normalizeAthleteName(r.athlete_name) === targetNormName);
        if (exactNameMatch) {
            return { targetId: exactNameMatch.lifter_id, resolvedBy: 'membership_number', personInternalId, memNum };
        }
    }

    // Priority 4 (Person 1 only): Fallback to collapsedLifterId / donorLifterId ONLY if identity-compatible
    if (splitIndex === 0) {
        const fallbackCandidates = [collapsedLifterId, donorLifterId]
            .filter((id, idx, arr) => typeof id === 'number' && id > 0 && arr.indexOf(id) === idx);

        for (const candidateId of fallbackCandidates) {
            const existingRow = await fetchUsawLifterById(db, candidateId);
            if (!existingRow) {
                return { targetId: candidateId, resolvedBy: 'collapsed_fallback', personInternalId, memNum };
            }

            const existingInt = existingRow.internal_id != null ? Number(existingRow.internal_id) : null;
            const existingMem = existingRow.membership_number != null && String(existingRow.membership_number).trim() !== ''
                ? String(existingRow.membership_number).trim()
                : null;

            const hasInternalIdConflict = personInternalId != null && existingInt != null && existingInt !== personInternalId;
            const hasMembershipConflict = memNum != null && existingMem != null && existingMem !== memNum;

            if (hasInternalIdConflict || hasMembershipConflict) {
                console.warn(
                    `  ⚠️ Refusing to bind Person 1 (internal_id=${personInternalId || 'null'}, membership_number=${memNum || 'null'}) ` +
                    `to anchor usaw_lifters.lifter_id=${candidateId} (internal_id=${existingInt || 'null'}, membership_number=${existingMem || 'null'}).`
                );
                continue;
            }

            return { targetId: candidateId, resolvedBy: 'collapsed_fallback', personInternalId, memNum };
        }
    }

    return { targetId: null, resolvedBy: null, personInternalId, memNum };
}

/**
 * Resolve the target lifter_id for a triaged unidentifiedCompetition card.
 * Prefers explicit assigned_lifter_id / target_lifter_id over legacy
 * membershipNumber and split_plan.splits array indices.
 */
function resolveTriagedCardTarget(card, splitPlan, targetLifterIds) {
    const rawExplicit = card.assigned_lifter_id ?? card.target_lifter_id;
    const explicitLifterId = rawExplicit != null && rawExplicit !== '' ? Number(rawExplicit) : null;
    if (Number.isInteger(explicitLifterId) && explicitLifterId > 0) {
        const matchedIndex = targetLifterIds.findIndex(id => Number(id) === explicitLifterId);
        return { targetId: explicitLifterId, splitIndex: matchedIndex, resolvedBy: 'lifter_id' };
    }

    const splits = Array.isArray(splitPlan?.splits) ? splitPlan.splits : [];
    let assignedSplitIndex = -1;
    let resolvedBy = null;

    if (card.assigned_membership) {
        const targetMem = String(card.assigned_membership).trim();
        assignedSplitIndex = splits.findIndex(
            s => s.membershipNumber && String(s.membershipNumber).trim() === targetMem
        );
        if (assignedSplitIndex >= 0) resolvedBy = 'membership_number';
    }

    if (assignedSplitIndex === -1) {
        if (typeof card.assigned_to === 'number' && card.assigned_to >= 0 && card.assigned_to < splits.length) {
            assignedSplitIndex = card.assigned_to;
            resolvedBy = 'assigned_to';
        } else if (typeof card.assigned_person === 'number' && card.assigned_person >= 1 && card.assigned_person <= splits.length) {
            assignedSplitIndex = card.assigned_person - 1;
            resolvedBy = 'assigned_person';
        }
    }

    if (assignedSplitIndex >= 0) {
        return {
            targetId: targetLifterIds[assignedSplitIndex],
            splitIndex: assignedSplitIndex,
            resolvedBy
        };
    }

    return { targetId: null, splitIndex: -1, resolvedBy: null };
}

/**
 * Execute a single approved split plan
 */
async function executeSplit(queueItem, options = {}) {
    const db = options.supabaseClient || supabase;
    const dryRun = typeof options.dryRun === 'boolean' ? options.dryRun : isDryRun;
    const queueId = queueItem.id;
    const collapsedLifterId = typeof queueItem.primary_entity_id === 'number' ? queueItem.primary_entity_id : 0;
    const evidence = queueItem.evidence || {};
    const splitPlan = evidence.split_plan;
    const sport80Verification = evidence.sport80_verification;

    const originalAthleteName = sanitizeAthleteName(
        splitPlan?.originalAthleteName || evidence.athlete_name || queueItem.title
    );

    // Fast Path: 100% Sport80-Verified Exact result_id Reassignments (multi-donor & zero-move safe)
    if (
        sport80Verification &&
        sport80Verification.batch_approvable === true &&
        Array.isArray(sport80Verification.reassignments)
    ) {
        const reassignments = sport80Verification.reassignments;
        console.log(`\n================================================================`);
        console.log(`⚙️  Executing Sport80-Verified Homonym Split for: "${originalAthleteName}"`);
        console.log(`   Queue ID:             ${queueId}`);
        console.log(`   Verification Status:  ${sport80Verification.status}`);
        console.log(`   Exact Reassignments:  ${reassignments.length}`);
        console.log(`   Approved By:          ${queueItem.resolved_by || 'Admin'}`);
        console.log(`   Mode:                 ${dryRun ? 'DRY-RUN (Simulate Only)' : 'LIVE EXECUTION'}`);
        console.log(`================================================================`);

        const involvedLifterIds = new Set();
        const affectedMeetIds = new Set();
        const deduplicatedCollisions = [];
        let movedCount = 0;
        let deduplicatedCount = 0;
        let skippedCount = 0;

        for (const sib of sport80Verification.siblings || []) {
            if (typeof sib.lifter_id === 'number' && sib.lifter_id > 0) {
                involvedLifterIds.add(sib.lifter_id);
            }
        }

        for (const move of reassignments) {
            if (typeof move.from_lifter_id === 'number' && move.from_lifter_id > 0) involvedLifterIds.add(move.from_lifter_id);
            if (typeof move.to_lifter_id === 'number' && move.to_lifter_id > 0) involvedLifterIds.add(move.to_lifter_id);

            const res = await applyResultReassignment(db, move, { dryRun });
            if (res.outcome === 'moved') {
                movedCount++;
                if (res.meetId) affectedMeetIds.add(res.meetId);
            } else if (res.outcome === 'deduplicated') {
                deduplicatedCount++;
                if (res.meetId) affectedMeetIds.add(res.meetId);
                if (res.collisionRecord) deduplicatedCollisions.push(res.collisionRecord);
            } else {
                skippedCount++;
            }
        }

        const uniqueLifterIds = Array.from(involvedLifterIds);
        if (!dryRun && (movedCount > 0 || deduplicatedCount > 0) && uniqueLifterIds.length > 0) {
            const queueRows = uniqueLifterIds.map(lid => ({
                federation: 'usaw',
                entity_id: lid,
                enqueued_at: new Date().toISOString()
            }));
            const { error: qErr } = await db
                .from('athlete_shard_queue')
                .upsert(queueRows, { onConflict: 'federation,entity_id' });
            if (qErr) {
                console.warn('  ⚠️ Failed to enqueue to athlete_shard_queue:', qErr.message);
            } else {
                console.log(`  📢 Enqueued ${uniqueLifterIds.length} athlete ID(s) to public.athlete_shard_queue.`);
            }
        }

        if (!dryRun && affectedMeetIds.size > 0) {
            const meetEnq = await enqueueMeetShards(db, 'usaw', Array.from(affectedMeetIds));
            if (meetEnq.enqueued > 0) {
                console.log(`  📢 Enqueued ${meetEnq.enqueued} meet ID(s) to public.meet_shard_queue.`);
            }
        }

        const summaryPayload = {
            executed_at: new Date().toISOString(),
            execution_mode: 'sport80_verified',
            verification_status: sport80Verification.status,
            reassignments_requested: reassignments.length,
            reassignments_applied: movedCount,
            reassignments_deduplicated: deduplicatedCount,
            reassignments_already_current: skippedCount,
            involved_lifter_ids: uniqueLifterIds,
            ...(deduplicatedCollisions.length > 0 ? { deduplicated_collisions: deduplicatedCollisions } : {})
        };

        if (dryRun) {
            console.log(`  🔄 [DRY RUN] Simulated Sport80-verified execution summary:\n`, JSON.stringify(summaryPayload, null, 2));
        } else {
            const { error: resErr } = await db
                .from('admin_review_queue')
                .update({
                    status: 'RESOLVED',
                    resolved_at: queueItem.resolved_at || new Date().toISOString(),
                    evidence: {
                        ...evidence,
                        execution_summary: summaryPayload
                    }
                })
                .eq('id', queueId);

            if (resErr) {
                throw new Error(`Failed to update status to RESOLVED for Queue ID ${queueId}: ${resErr.message}`);
            }
            console.log(`  ✅ Successfully finalized Admin Review Queue ID: ${queueId} (Status -> 'RESOLVED').`);
        }

        return summaryPayload;
    }

    if (!splitPlan || !Array.isArray(splitPlan.splits) || splitPlan.splits.length < 2) {
        throw new Error(`Queue ID ${queueId} split_plan is missing or has fewer than 2 candidate splits.`);
    }

    // Resolve donor / anchor lifter ID holding scorecards
    let donorLifterId = evidence.anchor_lifter_id || (collapsedLifterId > 0 ? collapsedLifterId : null);

    console.log(`\n================================================================`);
    console.log(`⚙️  Executing Homonym Split for: "${originalAthleteName}"`);
    console.log(`   Queue ID:             ${queueId}`);
    console.log(`   Collapsed Lifter ID:  ${collapsedLifterId}`);
    console.log(`   Anchor Lifter ID:     ${donorLifterId || 'Unresolved'}`);
    console.log(`   Distinct Persons:     ${splitPlan.splits.length}`);
    console.log(`   Approved By:          ${queueItem.resolved_by || 'Admin'}`);
    console.log(`   Mode:                 ${dryRun ? 'DRY-RUN (Simulate Only)' : 'LIVE EXECUTION'}`);
    console.log(`================================================================`);

    const targetLifterIds = [];
    const executionDetails = [];
    const affectedMeetIds = new Set();
    const extraInvolvedLifterIds = new Set();
    const deduplicatedCollisions = [];
    const processedResultIds = new Set();
    let verifiedReassignmentsApplied = 0;
    let deduplicatedCount = 0;

    // Step 1: Resolve or provision distinct usaw_lifters records for Persons 1..N
    for (let i = 0; i < splitPlan.splits.length; i++) {
        const person = splitPlan.splits[i];
        const resolved = await resolveSplitPersonLifterId(db, {
            person,
            splitIndex: i,
            originalAthleteName,
            collapsedLifterId,
            donorLifterId
        });
        const memNum = resolved.memNum;
        const personInternalId = resolved.personInternalId;
        let targetId = resolved.targetId;

        if (targetId && memNum && i === 0) {
            const existingTargetRow = await fetchUsawLifterById(db, targetId);
            if (existingTargetRow) {
                const existingInt = existingTargetRow.internal_id != null ? Number(existingTargetRow.internal_id) : null;
                const existingMem = existingTargetRow.membership_number != null && String(existingTargetRow.membership_number).trim() !== ''
                    ? String(existingTargetRow.membership_number).trim()
                    : null;

                if (personInternalId != null && existingInt != null && existingInt !== personInternalId) {
                    throw new Error(
                        `Refusing to update usaw_lifters.lifter_id=${targetId}: existing internal_id=${existingInt} conflicts with Person 1 internal_id=${personInternalId}.`
                    );
                }

                if (existingMem && existingMem !== memNum) {
                    throw new Error(
                        `Refusing to overwrite usaw_lifters.lifter_id=${targetId} membership_number=${existingMem} with ${memNum} during homonym split execution.`
                    );
                }

                if (!existingMem) {
                    const effectiveInternalId = existingInt != null ? existingInt : personInternalId;
                    const collidingRow = await findCrossInternalIdMembershipCollision(db, memNum, targetId, effectiveInternalId);
                    if (collidingRow) {
                        throw new Error(
                            `Refusing to assign membership_number=${memNum} to usaw_lifters.lifter_id=${targetId} (internal_id=${effectiveInternalId || 'null'}): ` +
                            `already owned by usaw_lifters.lifter_id=${collidingRow.lifter_id} ("${collidingRow.athlete_name}", internal_id=${collidingRow.internal_id || 'null'}).`
                        );
                    }

                    if (!dryRun) {
                        const { error: memUpdErr } = await db
                            .from('usaw_lifters')
                            .update({
                                membership_number: memNum,
                                athlete_name: originalAthleteName,
                                updated_at: new Date().toISOString()
                            })
                            .eq('lifter_id', targetId);
                        if (memUpdErr) {
                            throw new Error(`Failed to update membership_number on usaw_lifters.lifter_id=${targetId}: ${memUpdErr.message}`);
                        }
                    }
                }
            }
        }

        if (!targetId) {
            if (memNum) {
                const collidingRow = await findCrossInternalIdMembershipCollision(db, memNum, null, personInternalId);
                if (collidingRow) {
                    throw new Error(
                        `Refusing to insert new usaw_lifters row for "${originalAthleteName}" with membership_number=${memNum} (internal_id=${personInternalId || 'null'}): ` +
                        `already owned by usaw_lifters.lifter_id=${collidingRow.lifter_id} ("${collidingRow.athlete_name}", internal_id=${collidingRow.internal_id || 'null'}).`
                    );
                }
            }

            if (dryRun) {
                targetId = `SIMULATED_NEW_LIFTER_P${i + 1}`;
                console.log(`  👤 Person ${i + 1} (Index ${i}): [DRY RUN] Would create new usaw_lifters row for Member #: ${memNum || 'N/A'}`);
            } else {
                const insertPayload = {
                    athlete_name: originalAthleteName,
                    membership_number: memNum,
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString()
                };
                if (personInternalId != null && Number.isFinite(personInternalId)) {
                    insertPayload.internal_id = personInternalId;
                }

                const { data: insertRes, error: insertErr } = await db
                    .from('usaw_lifters')
                    .insert(insertPayload)
                    .select('lifter_id')
                    .single();

                if (insertErr) throw new Error(`Failed to create lifter for Person ${i + 1}: ${insertErr.message}`);
                targetId = insertRes.lifter_id;
                console.log(`  👤 Person ${i + 1} (Index ${i}): Created new lifter_id ${targetId} (Member #: ${memNum || 'N/A'})`);
            }
        } else if (i === 0) {
            if (!donorLifterId && typeof targetId === 'number') {
                donorLifterId = targetId;
            }
            console.log(`  👤 Person 1 (Index 0): Resolved primary lifter_id ${targetId} via ${resolved.resolvedBy} (Member #: ${memNum || 'N/A'})`);
        } else {
            console.log(`  👤 Person ${i + 1} (Index ${i}): Found existing lifter_id ${targetId} via ${resolved.resolvedBy} (Member #: ${memNum || 'N/A'})`);
        }

        targetLifterIds.push(targetId);
        executionDetails.push({
            person_index: i + 1,
            split_index: i,
            membership_number: memNum,
            lifter_id: targetId,
            confirmed_meets_reassigned: 0,
            triaged_meets_reassigned: 0
        });
    }

    // Step 2: Reassign confirmed competitions from splits[i].competitions or splits[i].meets
    for (let i = 0; i < splitPlan.splits.length; i++) {
        const targetId = targetLifterIds[i];
        const rawMeets = splitPlan.splits[i].competitions || splitPlan.splits[i].meets || [];
        const competitions = rawMeets.map(m => typeof m === 'object' && m ? m.meet_id : m).filter(Boolean);

        if (competitions.length > 0) {
            if (targetId === donorLifterId) {
                executionDetails[i].confirmed_meets_reassigned = competitions.length;
                console.log(`  📦 Person ${i + 1} (lifter_id: ${targetId}): Retains ${competitions.length} confirmed meet results on anchor lifter.`);
                continue;
            }

            if (dryRun) {
                executionDetails[i].confirmed_meets_reassigned = competitions.length;
                console.log(`  📦 Person ${i + 1} (lifter_id: ${targetId}): [DRY RUN] Would reassign ${competitions.length} confirmed meet results from donor ${donorLifterId || 'anchor'}.`);
            } else {
                let updateQuery = db
                    .from('usaw_meet_results')
                    .update({
                        lifter_id: targetId,
                        updated_at: new Date().toISOString()
                    })
                    .in('meet_id', competitions);

                if (donorLifterId) {
                    updateQuery = updateQuery.eq('lifter_id', donorLifterId);
                } else {
                    updateQuery = updateQuery.ilike('lifter_name', originalAthleteName);
                }

                const { data: updated, error: updateErr } = await updateQuery.select('result_id');
                if (updateErr) throw new Error(`Failed to reassign confirmed meets for Person ${i + 1}: ${updateErr.message}`);
                const count = updated ? updated.length : 0;
                if (count > 0) competitions.forEach(mid => affectedMeetIds.add(mid));
                executionDetails[i].confirmed_meets_reassigned = count;
                console.log(`  📦 Person ${i + 1} (lifter_id: ${targetId}): Assigned ${count} confirmed meet results.`);
            }
        }
    }

    // Step 2.5: Execute Sport80-verified exact result_id reassignments on manually approved PARTIAL / MISSING_INTERNAL_IDS tickets
    const verifiedMoves = Array.isArray(sport80Verification?.reassignments)
        ? sport80Verification.reassignments
        : (Array.isArray(splitPlan.verified_reassignments) ? splitPlan.verified_reassignments : []);

    for (const move of verifiedMoves) {
        if (!move || !move.result_id || !move.to_lifter_id) continue;
        if (typeof move.from_lifter_id === 'number' && move.from_lifter_id > 0) extraInvolvedLifterIds.add(move.from_lifter_id);
        if (typeof move.to_lifter_id === 'number' && move.to_lifter_id > 0) extraInvolvedLifterIds.add(move.to_lifter_id);

        const res = await applyResultReassignment(db, move, { dryRun });
        processedResultIds.add(Number(move.result_id));
        if (res.outcome === 'moved') {
            verifiedReassignmentsApplied++;
            if (res.meetId) affectedMeetIds.add(res.meetId);
        } else if (res.outcome === 'deduplicated') {
            deduplicatedCount++;
            if (res.meetId) affectedMeetIds.add(res.meetId);
            if (res.collisionRecord) deduplicatedCollisions.push(res.collisionRecord);
        }
    }

    // Step 3: Reassign triaged scorecards from unidentifiedCompetitions (lifter_id-first & multi-donor safe)
    const unidentifiedCompetitions = splitPlan.unidentifiedCompetitions || [];
    let triagedTotalMoved = 0;

    for (const card of unidentifiedCompetitions) {
        const { targetId, splitIndex } = resolveTriagedCardTarget(card, splitPlan, targetLifterIds);

        if (!targetId) {
            console.warn(`  ⚠️ Scorecard Meet ${card.meet_id} had no valid person assignment; left on anchor lifter_id ${donorLifterId || collapsedLifterId}.`);
            continue;
        }

        const rawCardDonor = card.from_lifter_id ?? card.lifter_id;
        const cardDonorId = (rawCardDonor != null && Number(rawCardDonor) > 0)
            ? Number(rawCardDonor)
            : donorLifterId;
        const meetId = card.meet_id;
        const meetDate = card.date || null;

        if (typeof cardDonorId === 'number' && cardDonorId > 0) extraInvolvedLifterIds.add(cardDonorId);
        if (typeof targetId === 'number' && targetId > 0) extraInvolvedLifterIds.add(targetId);

        if (card.result_id && processedResultIds.has(Number(card.result_id))) {
            continue;
        }

        if (cardDonorId && Number(targetId) === Number(cardDonorId)) {
            if (dryRun) {
                console.log(`  🎯 [DRY RUN] Scorecard Meet ${meetId} already on target lifter_id ${targetId}; no movement required.`);
            } else {
                console.log(`  🎯 Scorecard Meet ${meetId} already on target lifter_id ${targetId}; retained in place.`);
            }
            if (splitIndex >= 0) executionDetails[splitIndex].triaged_meets_reassigned += 1;
            triagedTotalMoved += 1;
            continue;
        }

        if (card.result_id) {
            const res = await applyResultReassignment(db, {
                result_id: card.result_id,
                from_lifter_id: cardDonorId,
                to_lifter_id: targetId,
                meet_id: meetId,
                meet_name: card.meet_name || null
            }, { dryRun });
            processedResultIds.add(Number(card.result_id));

            if (res.outcome === 'moved') {
                if (res.meetId) affectedMeetIds.add(res.meetId);
                if (splitIndex >= 0) executionDetails[splitIndex].triaged_meets_reassigned += 1;
                triagedTotalMoved += 1;
            } else if (res.outcome === 'deduplicated') {
                deduplicatedCount++;
                if (res.meetId) affectedMeetIds.add(res.meetId);
                if (res.collisionRecord) deduplicatedCollisions.push(res.collisionRecord);
                if (splitIndex >= 0) executionDetails[splitIndex].triaged_meets_reassigned += 1;
                triagedTotalMoved += 1;
            }
            continue;
        }

        // Legacy fallback when card.result_id is absent: resolve matching rows by (meet_id, donor, date)
        let lookupQuery = db
            .from('usaw_meet_results')
            .select('result_id, lifter_id, meet_id, meet_name')
            .eq('meet_id', meetId);

        if (cardDonorId) {
            lookupQuery = lookupQuery.eq('lifter_id', cardDonorId);
        } else {
            lookupQuery = lookupQuery.ilike('lifter_name', originalAthleteName);
        }

        if (meetDate) {
            lookupQuery = lookupQuery.eq('date', meetDate);
        }

        const { data: matchedRows, error: lookupErr } = await lookupQuery;
        if (lookupErr) {
            throw new Error(`Failed to look up scorecards for Meet ${meetId} (${meetDate || 'No Date'}): ${lookupErr.message}`);
        }

        const rowsToMove = (matchedRows || []).filter(r => !processedResultIds.has(Number(r.result_id)));
        if (rowsToMove.length === 0) {
            console.log(`  ℹ️  No donor scorecard found for Meet ${meetId} (${meetDate || 'No Date'}) on lifter_id ${cardDonorId || 'anchor'}; 0 rows changed.`);
            continue;
        }

        for (const row of rowsToMove) {
            const res = await applyResultReassignment(db, {
                result_id: row.result_id,
                from_lifter_id: row.lifter_id,
                to_lifter_id: targetId,
                meet_id: row.meet_id || meetId,
                meet_name: row.meet_name || card.meet_name || null
            }, { dryRun });
            processedResultIds.add(Number(row.result_id));

            if (res.outcome === 'moved') {
                if (res.meetId) affectedMeetIds.add(res.meetId);
                if (splitIndex >= 0) executionDetails[splitIndex].triaged_meets_reassigned += 1;
                triagedTotalMoved += 1;
            } else if (res.outcome === 'deduplicated') {
                deduplicatedCount++;
                if (res.meetId) affectedMeetIds.add(res.meetId);
                if (res.collisionRecord) deduplicatedCollisions.push(res.collisionRecord);
                if (splitIndex >= 0) executionDetails[splitIndex].triaged_meets_reassigned += 1;
                triagedTotalMoved += 1;
            }
        }
    }

    // Step 4: Enqueue all affected lifter_ids into public.athlete_shard_queue
    const allInvolvedIds = [
        ...targetLifterIds,
        donorLifterId,
        ...Array.from(extraInvolvedLifterIds)
    ].filter(id => typeof id === 'number' && id > 0);
    const uniqueLifterIds = Array.from(new Set(allInvolvedIds));
    if (!dryRun && uniqueLifterIds.length > 0) {
        const queueRows = uniqueLifterIds.map(lid => ({
            federation: 'usaw',
            entity_id: lid,
            enqueued_at: new Date().toISOString()
        }));

        const { error: qErr } = await db
            .from('athlete_shard_queue')
            .upsert(queueRows, { onConflict: 'federation,entity_id' });

        if (qErr) {
            console.warn('  ⚠️ Failed to enqueue to athlete_shard_queue:', qErr.message);
        } else {
            console.log(`  📢 Enqueued ${uniqueLifterIds.length} athlete IDs to public.athlete_shard_queue for immediate static shard generation.`);
        }
    }

    if (!dryRun && affectedMeetIds.size > 0) {
        const meetEnq = await enqueueMeetShards(db, 'usaw', Array.from(affectedMeetIds));
        if (meetEnq.enqueued > 0) {
            console.log(`  📢 Enqueued ${meetEnq.enqueued} meet ID(s) to public.meet_shard_queue for static meet shard generation.`);
        }
    }

    // Step 5: Mark the queue item as RESOLVED and persist execution summary
    const summaryPayload = {
        executed_at: new Date().toISOString(),
        collapsed_lifter_id: collapsedLifterId,
        donor_lifter_id: donorLifterId,
        distinct_persons_count: splitPlan.splits.length,
        verified_reassignments_applied: verifiedReassignmentsApplied,
        triaged_meets_reassigned: triagedTotalMoved,
        reassignments_deduplicated: deduplicatedCount,
        involved_lifter_ids: uniqueLifterIds,
        persons: executionDetails,
        ...(deduplicatedCollisions.length > 0 ? { deduplicated_collisions: deduplicatedCollisions } : {})
    };

    if (dryRun) {
        console.log(`  🔄 [DRY RUN] Simulated execution summary:\n`, JSON.stringify(summaryPayload, null, 2));
    } else {
        const updatedEvidence = {
            ...evidence,
            execution_summary: summaryPayload
        };

        const { error: resErr } = await db
            .from('admin_review_queue')
            .update({
                status: 'RESOLVED',
                resolved_at: queueItem.resolved_at || new Date().toISOString(),
                evidence: updatedEvidence
            })
            .eq('id', queueId);

        if (resErr) {
            throw new Error(`Failed to update status to RESOLVED for Queue ID ${queueId}: ${resErr.message}`);
        }
        console.log(`  ✅ Successfully finalized Admin Review Queue ID: ${queueId} (Status -> 'RESOLVED').`);
    }

    return summaryPayload;
}

/**
 * Main Runner
 */
async function main() {
    console.log('================================================================');
    console.log('🏛️  HOMONYM SPLIT EXECUTION ENGINE');
    console.log(`   Execution Mode:    ${isDryRun ? 'DRY-RUN (Simulation Only)' : 'LIVE EXECUTION'}`);
    if (targetQueueId) console.log(`   Target Queue ID:   ${targetQueueId}`);
    console.log(`   Batch Limit:       ${batchLimit}`);
    console.log('================================================================');

    try {
        let query = supabase
            .from('admin_review_queue')
            .select('id, category, status, title, primary_entity_type, primary_entity_id, resolved_by, resolved_at, evidence')
            .eq('category', 'homonym_split')
            .eq('status', 'APPROVED');

        if (targetQueueId) {
            query = query.eq('id', targetQueueId);
        } else {
            query = query.order('resolved_at', { ascending: true }).limit(batchLimit);
        }

        const { data: rows, error: fetchErr } = await query;

        if (fetchErr) {
            throw new Error(`Failed to fetch approved homonym splits: ${fetchErr.message}`);
        }

        console.log(`\n📋 Found ${rows ? rows.length : 0} approved homonym split(s) ready for execution.`);

        if (!rows || rows.length === 0) {
            console.log('✨ No approved homonym splits pending execution.');
            return;
        }

        let successCount = 0;
        let errorCount = 0;

        for (const item of rows) {
            try {
                await executeSplit(item);
                successCount++;
            } catch (splitErr) {
                console.error(`  ❌ Error processing Queue ID ${item.id}:`, splitErr.message);
                errorCount++;
            }
        }

        console.log('\n================================================================');
        console.log('🏁 EXECUTION SUMMARY');
        console.log(`   Processed:   ${rows.length}`);
        console.log(`   Successful:  ${successCount}`);
        console.log(`   Failed:      ${errorCount}`);
        console.log('================================================================\n');

        if (errorCount > 0) {
            process.exit(1);
        }

    } catch (err) {
        console.error('💥 Fatal engine error:', err.message);
        process.exit(1);
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    executeSplit,
    applyResultReassignment,
    resolveTriagedCardTarget,
    resolveSplitPersonLifterId,
    findCrossInternalIdMembershipCollision,
    isUniquePerformanceCollision,
    comparePerformanceRows,
    buildDeletedRowSnapshot,
    sharesPerformanceKey
};
