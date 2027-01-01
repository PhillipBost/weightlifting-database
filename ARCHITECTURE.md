# Weightlifting Database System Architecture

## 1. System Overview & Core Sync Model

The Weightlifting Database is an identity and performance graph connecting domestic, international, and regional weightlifting organizations:
- **USA Weightlifting (USAW)**: Domestic national governing body sanctioning United States competitions.
- **International Weightlifting Federation (IWF)**: International federation sanctioning world championships, Olympic qualifiers, and continental championships.
- **Open Weightlifting Competition Management System (owlcms)**: Digital platform powering local, regional, national, and international competition scoring.
- **Additional Governing Bodies**: Managed dynamically via `public.federation_registry`.

The system enforces a **decoupled graph topology**:
- **Identity Graph (`public.athlete_aliases`)**: An operational, pairwise edge table (`check_alias_type = 2`) that defines career equivalence across federations.
- **Evaluation Ledger (`public.athlete_linking_evaluations`)**: A federation-agnostic state machine and provenance ledger tracking the evaluation lifecycle of every athlete against every target federation.
- **Federation Registry (`public.federation_registry`)**: A longitudinal registry of governing bodies, localizations, and regional affiliations.

---

### Meet shard queue retries

`scripts/production/listener.js` and `scripts/production/owlcms-event-daemon.js` share the drain in `scripts/production/lib/meet-shard-refresh.js`. Startup, database notifications and a 30-second poll use the same local concurrency guard. Each process starts one poll independently of listener reconnects. The direct refresh and athlete paths are unchanged.

The owner-run migration `migrations/add_meet_shard_retry_support.sql` adds retry state to `public.meet_shard_queue`. Pause legacy consumers during the migration and worker replacement. Legacy consumers ignore retry state and can delete failed entries. Updated consumers require the new columns and never fall back to the old deletion behavior. Existing queued rows become eligible on migration. No shard payload fields change.

Each batch lists up to 100 due keys. A worker takes a nonblocking transaction-scoped PostgreSQL advisory lock for one federation and meet, then rereads eligibility. Busy keys are skipped. Producers can enqueue while a build is running. The worker uses the row's `xmin` and `ctid` system columns as a short-lived version check inside that transaction. A successful build deletes only its own version. A replaced row survives both successful and failed older attempts. The file write is outside database rollback, so interrupted work can rebuild the same file.

After a failed build the worker rolls back to its build savepoint and records `attempt_count`, `last_attempt_at` and up to 2,000 characters of `last_error`. The first five failures schedule `next_attempt_at` after 1 minute, 5 minutes, 15 minutes, 1 hour and 6 hours respectively. Polling can add up to one interval before an idle worker sees due work. Failure six sets `failed_at`, clears `next_attempt_at` and retains the row for manual review. An enqueue that assigns `enqueued_at` resets all retry fields even if its timestamp is unchanged. A database failure that prevents recording the outcome leaves the transaction unacknowledged for a later drain.

Queue counts now include delayed and exhausted work. Rows with `failed_at IS NOT NULL` require review. Rows with `failed_at IS NULL AND next_attempt_at <= statement_timestamp()` are due. A deleted source meet that the assembler cannot find follows the same retry policy as other failures.

### USA Weightlifting meet geography reconciliation

#### Scheduled ingestion

The shared calendar parser validates both endpoints and rejects nonexistent days, reversed ranges and dates outside the recorded edition. The address scraper checks the event header and reads the address and map from that panel. The entry scraper keeps both coordinates from a single source. Missing ranges provide no evidence for matching by name alone.

`scripts/geographic/lib/meet-geography-validation.js` checks venue evidence before automatic coordinate writes. It requires a street, city and recognized state, and a point inside a single matching polygon from `geojson_data/states/us_states.geojson`. City-only evidence can supply locality fields. Unknown, international and boundary-disputed points remain unresolved. Nominatim results must score at least four, include matching house number and street, and agree with available municipality, state and postal evidence. Direct maps do not independently establish a municipality. The checker holds competing evidence, including linked points more than 25 kilometers apart, for review.

Each Supabase client caches postal references from owner-verified venues for the run. A different five-digit postal code for the same normalized street, city and state blocks automatic enrichment. No reference value is copied. This check cannot verify postal assignments for previously unseen venues. Changing a coordinate pair replaces or clears its derived elevation. The `manual_verified_venue_<number>` strategy permits only missing elevation enrichment against unchanged coordinates. Other manual markers and existing manual elevations block that write.

`scripts/maintenance/daily_scraper.js` imports completed meets before scraping host addresses. The address scraper requires a unique name within the event date range. It passes the raw address, location text and optional Sport80 map coordinates to `createMeetIngestion` in `scripts/geographic/meet-geography-reconciler.js`. A single guarded update can store direct coordinates and fill the five missing structured fields together. The scraper preserves existing coordinates and holds differing raw addresses for review.

The entry scraper, unmatched listing resolver and listing geocoder run targeted reconciliation after a successful link or enrichment. The listing parser uses the same normalization rules as the completed meet. The daily discovery workflow orders the completed meet, entry and final location jobs. The completed meet geocoder checks newly imported rows by `scraped_date` over a rolling seven days, configurable with `MEET_GEOGRAPHY_LOOKBACK_DAYS`. This check precedes coordinate selection, including when no external geocoding is due. Elevation processing also runs independently. Explicit low-precision retries must improve the prior score before replacing coordinates.

The scheduled path fills blank structured fields only for eligible evidence without conflicts, parsing issues or spelling warnings. It builds a spelling reference from the projected archive once per active process and checks linked listings again before filling fields. Supabase target updates compare previously read values, including manual markers when present. The separate listing read and meet update cannot provide a cross-table transaction. A changed target or detected concurrent evidence change stops that update. The historical writer is never invoked by scheduled ingestion.

#### Standalone diagnostic

Running `scripts/geographic/meet-geography-reconciler.js` directly defaults to a read-only preview and makes no external geocoding requests. The historical writer can populate only `city`, `state`, `street_address`, `zip_code` and `country`. Coordinate precision does not control eligibility.

- Offline use runs `node scripts/geographic/meet-geography-reconciler.js --stdin` with a JavaScript Object Notation (JSON) object containing `meets` and `listings` arrays. Rows use the database column names and calendar dates in year-month-day order.
- Owner-only database use runs `node scripts/geographic/meet-geography-reconciler.js --database`. This mode quietly loads the repository’s `.env` file, preserving existing environment variables. With `DATABASE_URL` configured, the tool reads `public.usaw_meets` and linked `public.usaw_meet_listings` in one read-only, repeatable-read PostgreSQL transaction and rolls it back. A failed connection stops the preview.
- Without `DATABASE_URL`, the same command uses `SUPABASE_URL` with `SUPABASE_SECRET_KEY` or, if absent, `SUPABASE_SERVICE_ROLE_KEY`. Supabase reads both tables in key order, requesting up to 1,000 rows per page. Each page requests an exact count. Missing or changing counts, incomplete results, repeated keys, an empty meet set and links to missing meets stop the report. Separate requests cannot guarantee a consistent snapshot if data changes between pages. Only the finished report goes to standard output. Offline mode reads no credentials.
- `scripts/geographic/lib/meet-geography-normalizer.js` reads a comma-delimited domestic locality from the right, accepting a country before or after the postal code. It compares state postal codes with full names and proposes full state names. Repeated locality components must agree on city, state and any shared postal code. Conflicting embedded localities block the proposal even if another source agrees with one of them.
- The parser accepts a numbered street with an optional recognized venue prefix and a trailing unit or floor. The original address retains the venue, and the proposed street preserves the unit. Common final street suffixes expand for comparison only. Street or postal code disagreements withhold the disputed field.
- Each address and location text is evaluated separately. An unrecognized street structure supplies no proposals. A readable locality in that input still checks other evidence for contradictions. A valid completed-meet location can supply city and state when a linked address fails to parse. City, state or country conflicts, invalid structured localities, virtual events and manual geocoding markers block the entire proposal. Populated fields are preserved. Offline rows may also supply `manual_correction: true`. Intentional blanks without a marker cannot be distinguished from missing data.
- Each detailed `parsingIssues` entry identifies the source and reason. `parsingIssuesBySource` counts input failures, so several entries can belong to the same meet. Reasons distinguish missing municipalities, unknown states, unrecognized streets, conflicting embedded localities, country-only addresses and date-only values. `reasons.malformed_listing_with_meet_location` counts meets with a completed-meet proposal despite a linked parsing failure. Offline extracts without listing names or start dates can check contradictions but cannot establish class C eligibility.

| Class | Preview decision |
|---|---|
| A | Prefer the completed meet address. |
| B | Use the completed meet location text for fields absent from the parsed address. |
| C | Use an exact matched listing when its own parsed address agrees with its structured city and state. The link, name and start date must match. One such listing suffices for a proposal. Its address and structured values may share a source. |
| D | Retain an incomplete listing-only locality under `reviewLocation` for review. Repetition alone cannot qualify it. |
| E | Exclude a blocked or conflicting record with no eligible changes. Even weak links can flag contradictions. |
| F | No usable verified source supplies a missing locality. |
| existing | The locality is already present and there are no proposals or blocking conflicts. |

The report counts each meet once in `classifications` using its first proposed field in city, state, street, postal code and country order. Each proposed field also carries its own class and source. `recovered` counts fields by completed meet or listing, including mixed sources. `coverage` counts nonblank fields before and after proposals. Each year, level and strategy group includes projected counts for the five structured fields. Coordinate validity is separate from presence.

`unresolved.city` counts each remaining missing city once by primary reason. `unresolved.anyStructuredField` does the same for meets missing any structured field. Detailed `reasons` can overlap. `spellingWarnings` compares projected city names of at least six characters within the same normalized state, flagging a single insertion, deletion, substitution or adjacent transposition. Warnings include meet identifiers and leave spellings and projected counts unchanged. Similar names can represent distinct places. Records without changes or issues are omitted from the detail array.

#### Guarded historical backfill

The optional `--clean-only` filter works with either preview input. It selects classes A, B and C and excludes a whole meet if either spelling in a warning implicates it, any field conflicts or any input failed parsing. Coordinate issues and missing raw text alone do not disqualify a meet. The report gives eligible and deferred meet counts, field totals, observed and projected coverage, the proposed entries for meet 7537 and a field-level `audit`. A clean preview is a proposal. It does not reserve the batch or persist approval.

Only an owner-authorized invocation with all three flags `--database`, `--execute` and `--clean-only` can write. Execution requires a direct PostgreSQL connection through `DATABASE_URL`. Supabase web requests and offline input are preview-only. The direct reader also checks an optional `manual_correction` field on completed meets. Execution recomputes eligibility on current data. A prior Supabase preview can differ from the direct preflight.

The writer prepares changes from a consistent read-only snapshot. For a nonempty batch it starts a separate transaction and rejects reads subject to row security filtering. It requests immediate `SHARE ROW EXCLUSIVE` locks on both meet and listing tables. Ordinary reads can continue. Other writers can be blocked until completion, and an unavailable lock aborts this run. All selected evidence is reread under the locks, including rows outside the batch because they affect spelling warnings. A difference from preflight aborts the transaction.

Updates are grouped by changed columns, parameterized and guarded against populated targets. An unexpected row count, failed statement or mismatch between the expected and reread meet or listing data rolls back the entire batch. Actual coverage comes from the verification read inside the transaction. A confirmed commit returns `committed` and an empty batch returns `no_changes`. An unconfirmed commit requires checking database state before retrying. The tool writes the audit to standard output only, with meet identifier, field, previous and new values, classification and evidence source. Retain that output for the historical record. No separate audit table or file is created.

## 2. Federation-Agnostic Athlete Linking & Evaluation Ledger

Ingestion pipelines across all federations must decouple topological identity edges (`public.athlete_aliases`) from evaluation lifecycle states.

### 2.1 Ledger Schema & Lifecycle States
Evaluations are recorded in `public.athlete_linking_evaluations` keyed by `(source_federation_id, source_athlete_id, target_federation_id)` referencing `public.federation_registry(id)`:

- **`PENDING`**: Athlete has been ingested or updated; evaluation against the target federation is queued.
- **`MATCHED`**: Confidence score $\ge 80\%$. A pairwise row is inserted into `public.athlete_aliases` and full provenance is logged in `evidence_breakdown`.
- **`REVIEW_NEEDED`**: Confidence score between $60\%$ and $79\%$. Candidate details are staged for human review in the administrative triage queue. Zero rows are written to `public.athlete_aliases`.
- **`VETTED_ISOLATED`**: Confidence score $< 60\%$ or candidate pool demographic empty. The athlete has been vetted with no peer match found. Subsequent ingestion passes skip this athlete.

### 2.2 Telemetry & Provenance
Evaluations must persist complete provenance in `evidence_breakdown` (demographic matching, token overlap, career performance deltas) alongside numeric confidence scores and algorithm version tags.

### 2.3 Alias Separation Reviews & Proactive Conflict Alerts

Reported combined profiles (across `external_profile_link`, `athlete_profile`,
`athlete_name`, and `athlete_metadata`) and blocked USA Weightlifting (USAW)
transitive collisions are staged in `public.admin_review_queue` with snapshots
of their connected identity graph (`usaw_profiles`, `alias_edges`, and
`candidate_alias_id`). Administrator resolution via `public.resolve_alias_review`
validates the selected edge with row-level locks and atomically removes it,
records its federation-qualified endpoints in `public.rejected_athlete_aliases`,
updates matching evaluation rejection lists, queues affected athlete shards, and
finalizes the review and any linked issue ticket. An alias trigger blocks
automatic (`manual_override = false`) re-insertion of rejected pairs while
allowing explicit administrator `manual_override = true` to un-reject.
Verification without separation leaves the graph unchanged, and mixed-issue
tickets remain `under_review` for manual completion.

Proactive non-blocking alerts also stage deduplicated `PENDING` tickets in
`public.admin_review_queue` when 2+ distinct `usaw_lifters` share a
`membership_number` (`category = 'shared_membership_number'`) or when shard
generation in `scripts/production/assembler.js` detects a shared membership
shard key or an unverified multi-`internal_id` shard (`category = 'conflicting_shard_write'`).

---

## 3. Universal Demographic Anchoring & Peer Parity

1. **Universal Demographic Anchoring**:
   - Cross-federation candidate discovery across ALL federations must strictly enforce the identical demographic anchor: `(gender, birth_year)`.
   - Never query candidate pools using unanchored surname filters or arbitrary limits on `usaw_lifters`.
   - Because `usaw_lifters` stores demographics at the competition level, USAW candidate resolution must query `usaw_meet_results` by `(gender = oLifter.gender, birth_year = oLifter.birth_year, last_name)` before evaluating token overlap.
   - Never rely on federation-specific identifiers (e.g. domestic membership numbers) for cross-federation imports.

2. **Multi-Federation Peer Parity & Graph Enrichment**:
   - Federations (USAW, IWF, owlcms, etc.) are equal peer nodes in an identity graph.
   - USAW is never treated as a "primary" bucket that supersedes or erases IWF records, nor is IWF a "fallback" to be dropped when a USAW match exists.
   - Cross-federation matching must evaluate candidate pools independently.
   - An athlete matching multiple federations must have all pairwise links persisted in `public.athlete_aliases`.
   - Code must never contain mutual erasure logic (e.g. `iwf_db_lifter_id: resolvedUsawId ? null : resolvedIwfId`) or winner-take-all federation competition.
   - Re-evaluation passes must check existing aliases for missing federation links rather than filtering them out via monolithic flags.

3. **Pairwise Edge Integrity (`check_alias_type = 2`)**:
   - `public.athlete_aliases` strictly enforces that each row represents exactly two non-null entity IDs (`check_alias_type = 2`).
   - Multi-federation enrichment (e.g. USAW + IWF + owlcms) and intra-federation duplicate linking (IWF $\leftrightarrow$ IWF, owlcms $\leftrightarrow$ owlcms) must always be inserted as distinct pairwise rows (`USAW ── owlcms`, `IWF ── owlcms`, `owlcms ── owlcms_2`), never combined into a 3-way row.

---

## 4. Full Symmetrical Identity Pairing Across Federations

Ingestion pipelines for each federation must symmetrically evaluate incoming/presumed-new athletes against existing athletes across all federations:
- **owlcms Ingestion** (`link-new-owlcms-athletes.js`): `owlcms ↔ owlcms`, `owlcms ↔ USAW`, `owlcms ↔ IWF`.
- **USAW Ingestion** (`link-new-usaw-athletes.js`): `USAW ↔ USAW`, `USAW ↔ IWF`, `USAW ↔ owlcms`.
- **IWF Ingestion** (`link-new-iwf-athletes.js`): `IWF ↔ IWF`, `IWF ↔ USAW`, `IWF ↔ owlcms`.

Every cross-federation link must adhere to universal demographic anchoring `(gender, birth_year)` and strictly pairwise alias integrity.

---

## 5. owlcms Ingestion, Quarantine & Concurrency Pipeline

1. **Zero-Contamination Pre-Check**:
   - All uploaded owlcms JSON exports must be validated against `public.owlcms_meets` by `(meet_name, start_date)` and `raw_payload_hash`.
   - Collision meets (duplicate names/dates or alternative revisions like v1/v2) must be held in quarantine.
   - **Zero rows** may be written to `public.owlcms_lifters` or `public.owlcms_meet_results` during a quarantine hold.

2. **Triage Resolution Lifecycle**:
   - **Production review schema**. As of 2027-01-01 (Eastern Standard Time), the owner verified the optional review selections parameter, service access and the corrected audit constraint. Older installations missing `approved_separate` use `migrations/fix_owlcms_review_audit_action_check.sql` to match the canonical review queue migration. The owner reported that `tests/owlcms-review-selections.sql` passed after the correction. Its simulated publication rolls back and does not verify deployed worker or archive behavior.
   - **Review selections**. The owner applies `migrations/add_owlcms_review_uploader_selections.sql` after `migrations/add_owlcms_review_queue.sql`. The server submits the direct-upload object as optional `p_uploader_selections` to `public.submit_owlcms_review_request`. The nullable binary JavaScript Object Notation (JSONB) column `public.owlcms_review_requests.uploader_selections` stores it independently of the archived file and hashes. Omitted or null input leaves the field null. The submission response is unchanged.
   - **Separate-meet integration contract**. Read the saved object with the authorized review request by `request_id`. Pass it to the municipality parser and copy it to the staged meet's `uploader_selections`. A cleared host country overrides its selected code. A cleared city stays null. Clearing a subdivision preserves a valid municipality. Legacy null selections use the file alone. Keep parent revision checks, hashes and approval replay handling intact. The approval procedure records the staged meet identifier and does not stage the child itself.
   - **Reject & Delete**: Deletes staged metadata and removes the `.json.gz` file from `owlcms-archives`.
   - **Reject & Blacklist Hash**: Stores the `raw_payload_hash` in the rejected signatures index to automatically reject future duplicate uploads at the gateway.
   - **Accept & Ingest**: Triggers the insertion of athletes into `owlcms_lifters` and appearances into `owlcms_meet_results`, followed by cross-federation alias linking.

3. **Post-Ingestion Pipeline & Concurrency**:
   - Triggered either via API (`POST /api/pipeline/run`) or event-driven PostgreSQL notifications (`pg_notify('owlcms_pipeline_event')`).
   - Enforced by a Singleton Mutex Lock with live process verification and stale-lock timeout (`scripts/production/run-owlcms-pipeline.js`).
   - Each geocoding sweep and applied host subdivision backfill requests one archive refresh if any published meet geography writes succeeded, even if later rows fail. Set `REVALIDATION_ORIGIN` to the frontend Hypertext Transfer Protocol Secure (HTTPS) origin without a path. The worker sends `POST /api/revalidate` with `{"path":"/archive"}` and `x-revalidate-secret` from `REVALIDATION_SECRET` or, if blank, `OWLCMS_API_KEY`. Redirects are blocked. Failures and five-second timeouts produce warnings and leave saved corrections intact. This refresh runs independently of later shard generation.
   - Overlapping meet imports never spawn duplicate runners; the active process executes a self-draining loop until all `PENDING` lifters across all newly uploaded meets are linked.

4. **Change-Triggered Automation Daemon**:
   - Persistent worker daemon (`scripts/production/owlcms-event-daemon.js`) connects to PostgreSQL via `LISTEN owlcms_pipeline_event`, `LISTEN athlete_shard_event`, `LISTEN meet_shard_event`, `LISTEN cross_federation_drain_event`, and `LISTEN admin_script_run_event`.
   - Wakes up instantaneously upon `INSERT`, `UPDATE`, or `DELETE` across athlete, meet, result, location/listing, and alias tables (`public.athlete_shard_queue`, `public.meet_shard_queue`), `QUEUED` cross-federation drain requests (`public.cross_federation_drain_runs`), and `QUEUED` allowlisted Admin User Interface (UI) script jobs (`public.admin_script_runs`).
   - Debounces burst imports, executes `runPipeline()`, atomically claims and runs queued cross-federation athlete-linking drains via `scripts/production/lib/cross-federation-drain-worker.js` and allowlisted admin scripts (including Puppeteer-based Sport80 auditors/verifiers) via `scripts/production/lib/admin-script-worker.js`, and automatically updates affected static athlete shards (`/{federation}/{shardId}/{id}.json.gz`) and meet shards (`/meets/{federation}/{shardId}/{meetId}.json.gz`) on disk without polling or open inbound firewall ports.

---

## 6. Longitudinal Federation & Regional Registry (`public.federation_registry`)

1. **Canonical Governing Body Linkage**:
   - Meets ingested across all federations link to canonical governing bodies via `federation_id` in `public.owlcms_meets`.
   - Identity graph spans `public.federation_registry`, `public.federation_localizations`, `public.federation_affiliations`, and `public.federation_headquarters`.
   - Resolution must query `search_federations(query_text, as_of_date)` using meet start dates for Point-in-Time (PIT) matching against temporal names and acronyms (`valid_from`, `valid_until`).

2. **Strict Vetting Standard**:
   - Verified entries (`is_verified = true`) must cite primary source governing documents (constitutions, corporate filings). Multiple historical names in the same language are bound by `UNIQUE (federation_id, language_code, full_name)`.

3. **Auto-Discovery Protocol**:
   - When an ingested meet specifies an unseen or unrecognized federation/club, the system non-destructively captures it (`is_verified = false`) in `public.federation_registry` rather than failing or rejecting the meet.

4. **Authentic Primary-Source Representation (Zero Artificial Identifiers)**:
   - Never synthesize, invent, or editorialize artificial abbreviations, acronyms, or identifiers to resolve namespace, schema, or key collisions.
   - All entity names, acronyms, and historical aliases must strictly reflect verified primary-source governing documents (constitutions, official directories, statutes).
   - Real-world acronym collisions (e.g., Arabic Weightlifting Federation `AWF` vs. Asian Weightlifting Federation `AWF` vs. Australian Weightlifting Federation `AWF`) are genuine domain realities that must be handled structurally (via `public.federation_localizations`, nullable `short_code`, and disambiguation ranking), never obscured by fabricated labels.

## International Weightlifting Federation (IWF) archive coverage

The service-role view `public.iwf_archive_coverage` joins canonical meet dates and actual lift evidence to the most recent comparable import snapshot. The function `public.get_latest_imported_iwf_competition()` orders qualifying meets by competition date independently of job history.

The existing administrative worker runs `iwf_results_discovery` against official result listings and download categories. It reads archive coverage and returns competition findings through the existing job summary. Only a separate successful live import can append a verified fingerprint to `public.iwf_result_source_snapshots`. See the [integration contract](docs/IWF_RESULTS_DISCOVERY.md).

