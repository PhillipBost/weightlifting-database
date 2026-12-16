# International Weightlifting Federation (IWF) results administration

## Access and deployment

The owner applies `migrations/add_iwf_results_discovery.sql` after the canonical date migration in a database supporting security-invoker views (PostgreSQL 15 or newer). The worker and administrative backend use the service role. Keep this credential on the server. The administrative backend must authorize the operator before exposing either operation. This repository supplies database and worker interfaces. It does not install a web route or change a separate frontend allowlist.

## Latest imported competition

Call `supabase.rpc('get_latest_imported_iwf_competition')` from the administrative backend without arguments. Check the error before interpreting the data. Successful data is a single object or `null` for an empty qualifying archive.

| Field | Value |
| --- | --- |
| `competition_name` | Official name stored in `iwf_meets.meet`, possibly missing on legacy rows |
| `competition_date` | Calendar date in year-month-day order. Display as a date without timezone conversion |
| `db_meet_id` | Internal numeric meet identifier |
| `iwf_event_id` | Official identifier as text or null |
| `source_url` | Official source uniform resource locator (URL) or null when unavailable |

The view checks nonzero signed attempts, best lifts and totals, including unsuccessful attempts. Empty, zero-only and future records cannot qualify. The date cutoff uses America/New_York. Ties use descending internal meet identifier. Import time, snapshot time, cached counts and job history have no role in ordering. Dry runs do not insert competition records. Historical rows lack a separate simulation marker.

## Discovery job

Submit through the existing administrative script queue. The request uses JavaScript Object Notation (JSON).

```json
{
  "script_key": "iwf_results_discovery",
  "args_json": ["--from-year", "2025", "--to-year", "2026"]
}
```

Both years are inclusive. Empty arguments cover 1998 through the current Eastern calendar year. The worker scans all configured result sections for split years and paginated event document categories available for those years. Discovery reads archive coverage and public source pages. Only the queue infrastructure writes job state, logs and the response. Discovery never invokes an import.

Read `admin_script_runs.summary_json` on successful completion. A failed job, timeout, missing summary or unsupported schema version is an error. An incomplete scan can still provide findings. Show its source errors and avoid claiming full coverage. The worker log limit applies. A response exceeding 3,900,000 bytes fails explicitly and can be requested in smaller year ranges.

```ts
type Status = 'new_results' | 'revised_results' | 'previously_imported'
  | 'start_list_only' | 'unresolved'
type Publication = {
  type: 'results' | 'results_book' | 'start_list' | 'listing'
  title: string
  source_url: string
  iwf_event_id: string | null
  published_at: string | null
  version: string | null
  year: number
  competition_name: string | null
  competition_date?: string | null
  city?: string
  importable?: boolean
}
type Finding = {
  status: Status
  revision_status: 'unknown' | 'confirmed' | 'unchanged' | 'not_applicable'
  reason: string | null
  competition_name: string
  competition_date: string | null
  db_meet_id: number | null
  iwf_event_id: string | null
  discovered_at: string
  source_url: string
  publications: Publication[]
  import_supported: boolean
  import_parameters: null | {
    event_id: string
    year: number
    date: string
    url: string
    force: boolean
  }
}
type Discovery = {
  schema_version: 1
  from_year: number
  to_year: number
  discovered_at: string
  coverage_complete: boolean
  summary: Record<Status, number>
  findings: Finding[]
  source_errors: Array<{ source_url: string, message: string }>
}
```

Timestamps include an Eastern offset. Publication times remain null without an explicit source time and offset. The download document number is preserved in the source link. It never substitutes for an official event identifier. A download can join a listing by unique normalized name, year and city. Missing event identity, conflicting dates and ambiguous archive matches need review. A listing without readable results provides no proof of a start list.

| Status | Operator action |
| --- | --- |
| `new_results` | Review a published event without imported lifts |
| `revised_results` | Review confirmed changes before forcing a separate import |
| `previously_imported` | Show existing meet and independent revision evidence |
| `start_list_only` | Wait for results |
| `unresolved` | Inspect source links and identity |

## Separate import action

Enable an import only for a reviewed finding with `import_supported` and non-null parameters. Document-only and totals-only sources lack supported attempt ingestion. With `p` set to the returned parameters, construct a separate request.

```js
const request = {
  script_key: 'iwf_scraper',
  args_json: [
    '--event-id', p.event_id, '--year', String(p.year),
    '--date', p.date, '--url', p.url,
    ...(p.force ? ['--force'] : [])
  ]
}
```

Append `--dry-run` to simulate. The event link and date allow direct import without a cached annual file. The importer uses its existing upsert behavior. Review removed scorecards separately because a reimport does not reconcile deletions.

## Revision evidence

The importer records a baseline only for a complete, successful live import whose signed scorecards agree with a fresh reading of the official page. Version 1 sorts by normalized row content including gender, weight class, name, nation, birth year, attempts, best lifts and computed totals. It excludes presentation order, publication labels, body weight and rank. Missing sections, incomplete attempts, inconsistent totals-table counts, local files, name-only operations, limited imports and simulations cannot establish a comparable baseline.

Only a matching event, source link and fingerprint version permit an unchanged or confirmed determination. Legacy imports, single-section pages and unverified evidence retain unknown revision status. A new event or start list has no applicable baseline. Downloaded books supply publication metadata only. Discovery does not compare book contents or infer revisions from dates or version labels.

Offline checks run with `node tests/iwf-results-discovery.test.js`. They use fixtures and inspect migration text without connecting to a database.
