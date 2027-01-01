# Changelog

All notable changes to the Weightlifting Database project will be documented in this file.

## [Fixed] - 2027-01-01 (Eastern Standard Time)

- Open Weightlifting Competition Management System subdivision resolution now recognizes Santo Domingo de Guzmán and the Arabic name for Riyadh within their respective host countries. It treats Paraguay’s two capital district labels as equivalent. Only Santo Domingo may ignore a missing search label, and populated results must agree with the reverse lookup and district code. Recorded responses for meets 45, 41 and 40 passed local tests. Deployment and production retries are pending.
- Restored the missing `approved_separate` action in the production Open Weightlifting Competition Management System review audit constraint. The owner applied `migrations/fix_owlcms_review_audit_action_check.sql` and reported a successful rerun of `tests/owlcms-review-selections.sql`. The test rolls back its simulated publication. Worker deployment, live archive verification and shard regeneration remain pending.

## [Added] - 2026-12-31 (Eastern Standard Time)

- Open Weightlifting Competition Management System review requests can store optional uploader selections independently of the quarantined file. The submission procedure keeps existing callers and response fields compatible. The owner applied the production migration and verified service access. Direct uploads and separate-meet staging share the frontend publication helper.

- Open Weightlifting Competition Management System geographic sweeps and applied subdivision backfills now request one authenticated `/archive` refresh per run with saved changes. Failures are logged without undoing corrections. Deployment requires `REVALIDATION_ORIGIN` and either `REVALIDATION_SECRET` or `OWLCMS_API_KEY`.

## [Fixed] - 2026-12-31 (Eastern Standard Time)

- Open Weightlifting Competition Management System publication and catch-up sweeps recover address evidence for a matching published municipality even before the first inference snapshot. They recheck host evidence, preserve reviewed and blank cities and skip protected locations.

- International Weightlifting Federation imports now parse the country suffix separately, recover city names from original event cards and preserve populated locations on repeat imports. Olympic Weightlifting Competition Management System imports and publication sweeps separate recognizable host addresses from municipalities, keep original evidence for retries, respect manual corrections and require matching venue and municipality evidence for new coordinates. These backend changes require deployment. The owner verified 29 historical corrections across 22 meets and reported rebuilding their shards.
- USA Weightlifting scrapers and geocoders now check competition dates, venue evidence, state boundaries and conflicting postal codes. They hold ambiguous locations, prevent city-only venue coordinates and clear stale elevations when points change. Verified manual venue coordinates can receive missing elevation without moving the point.
- USA Weightlifting ingestion now imports completed meets before address collection and fills missing structured host geography independently of coordinate precision. Entry scraping, listing matching and both geocoders share normalization and preservation rules. A seven-day import check catches recent incomplete records. Existing populated geography, manual markers, direct coordinates and elevation are protected during normal ingestion.
- Meet shard queue workers now delete only successfully built versions, coordinate concurrent builds and preserve newer enqueues. Five delayed retries precede manual review on the sixth failure. A fresh enqueue clears retry history. The listener and daemon poll every 30 seconds. This change requires the owner-run `migrations/add_meet_shard_retry_support.sql` migration and deployment of both workers.
- The read-only meet geography preview now recognizes venue prefixes, preserves unit details and checks repeated localities for agreement. A malformed source no longer vetoes independently supported geography solely because parsing failed. The report identifies the source of each parsing problem. Production ingestion and historical records are unchanged.
- The meet geography preview now loads the repository’s `.env` in database mode and supports paginated Supabase reads when `DATABASE_URL` is absent. Failed requests and detected incomplete reads stop the report.

## [Added] - 2026-12-31 (Eastern Standard Time)

- Added a conservative historical meet geography preview and an explicit owner-only PostgreSQL write mode. The writer rechecks source and target data under locks, fills only blank eligible fields, verifies the batch before commit and reports field-level changes and observed coverage. Supabase web requests remain preview-only. No historical execution or scheduled ingestion changes accompanied this implementation.
- Expanded the read-only meet geography preview to evaluate single matched listings against their own addresses. It reports recovery classes, field sources, projected group coverage, primary exclusions and possible city spelling variants. Street and postal code conflicts now withhold only the disputed fields. No historical records or scheduled workflows changed.
- Added a read-only USA Weightlifting meet geography preview with field-level evidence, conflict reporting and projected coverage by event year, level and geocoding strategy. Synthetic tests cover meet 7537, repeat runs and preservation of existing values. Production ingestion and stored records remain unchanged.

## [Fixed] - 2026-12-30 (Eastern Standard Time)

- Open Weightlifting Competition Management System (OWLCMS) imports and post-publication geography sweeps now share host subdivision verification. The historical tool previews by default, reports coverage by country, and checks for concurrent corrections before filling missing values. Organization and competition scope do not determine physical location.

## [Added] - 2026-12-20 (Eastern Standard Time)

- **Symmetric Transitive `linked_federation_meets` & Direct USA Weightlifting (USAW) ↔ International Weightlifting Federation (IWF) Meet Overlap Linker (`scripts/production/assembler.js`, `scripts/production/link-usaw-iwf-meets.js`, `scripts/production/link-new-usaw-athletes.js`, `scripts/production/link-new-iwf-athletes.js`)**:
  - Replaced `fetchConfirmedTargetMeetsForOwlcms()` in `scripts/production/assembler.js` with symmetric `WITH RECURSIVE` helper `fetchConfirmedConnectedMeets(client, federation, meetId)` across all three meet shard types (`owlcms`, `usaw`, `iwf`), emitting `linked_federation_meets` with `hop_distance` so transitive confirmed hubs (e.g. `iwf:705 ↔ owlcms:4 ↔ usaw:7496`) link directly across federations while keeping `linked_owlcms_meets` and `owlcms_enrichment` unchanged.
  - Added `scripts/production/link-usaw-iwf-meets.js` to detect direct USAW ↔ IWF same-event overlaps across `public.athlete_aliases` within `--day-window` (default `14` days) with exact snatch + clean and jerk (C&J) matches for meets with no Open Weightlifting Competition Management System (OWLCMS) upload. Supports `--all` (historical backfill), `--days`, `--usaw-meet-ids`, `--iwf-meet-ids`, and `--dry-run`, staging rows strictly as `status = 'detected'` and skipping `manual_override = true` or `status = 'rejected'` rows.
  - Added non-fatal, credential-safe post-linking hooks calling `runLinkUsawIwfMeets({ days: 7, dryRun: isDryRun })` at the end of `scripts/production/link-new-usaw-athletes.js` and `scripts/production/link-new-iwf-athletes.js`.

- **Reverse Cross-Federation Meet Links, `YYYY-MM-DD` Date Formatting & Scorecard Progression Fields (`scripts/production/assembler.js`)**:
  - Added `fetchConfirmedTargetMeetsForOwlcms()` and emitted `linked_federation_meets` on Open Weightlifting Competition Management System (OWLCMS) meet shards (`/meets/owlcms/{shardId}/{meetId}.json.gz`) strictly from `status = 'confirmed'` rows in `public.cross_federation_meet_links`, enabling reverse links to USA Weightlifting (USAW) and International Weightlifting Federation (IWF) meets.
  - Updated `enrichResultsWithConfirmedOwlcms()` to format `start_date`, `end_date`, and `exact_birth_date` as `YYYY-MM-DD` via `TO_CHAR(..., 'YYYY-MM-DD')` and attach compact `entry_total` and `attempt_progression` (non-null `snatch`/`cleanJerk` declaration, change, actual lift, and lift time keys extracted from `owlcms_meet_results.raw_payload`).

- **Cross-Federation Meet Overlap Detection & Confirmed-Only Open Weightlifting Competition Management System (OWLCMS) Shard Enrichment (`migrations/create_cross_federation_meet_links.sql`, `scripts/production/link-owlcms-meets.js`, `scripts/production/run-owlcms-pipeline.js`, `scripts/production/assembler.js`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/create_cross_federation_meet_links.sql` creating `public.cross_federation_meet_links` (pairwise meet-level link table mirroring `public.athlete_aliases`) with Row-Level Security (RLS) restricted to `service_role`/`postgres`, automatic `updated_at` trigger, and `public.meet_shard_queue` triggers firing when `status = 'confirmed'` links change.
  - Added `scripts/production/link-owlcms-meets.js` to detect OWLCMS ↔ USA Weightlifting (USAW) and International Weightlifting Federation (IWF) same-event overlaps across `public.athlete_aliases` using date proximity (default `±7` days) and exact snatch + clean and jerk (C&J) matches, classifying `full_1_to_1`, `subset_overlap`, and `single_athlete_overlap`, staging rows as `status = 'detected'`, and skipping `manual_override = true` or `status = 'rejected'` rows. Supports `--meet-id`, `--day-window`, and `--dry-run`.
  - Updated `scripts/production/run-owlcms-pipeline.js` with non-fatal Step 2.5 running `scripts/production/link-owlcms-meets.js` immediately after cross-federation athlete linking.
  - Updated `scripts/production/assembler.js` (`assembleUsawMeetPayload`, `assembleIwfMeetPayload`, and `enrichResultsWithConfirmedOwlcms`) to attach non-destructive `linked_owlcms_meets` and per-result `owlcms_enrichment` (`snatch_1_time`..`cj_3_time`, `session_name`, `lot_number`, `start_number`, `scale_weight_kg`, `exact_birth_date`) strictly from `status = 'confirmed'` links while leaving USAW/IWF source columns untouched.

## [Added] - 2026-12-19 (Eastern Standard Time)

- **Transitive Connected-Component `CONFIRM_MATCH` Remote Procedure Call (RPC), Evaluator Cluster Suppression & Meet-Shard Transitive Alias Flags (`migrations/add_confirm_athlete_match_rpc.sql`, `scripts/production/run-athlete-linking-evaluator.js`, `scripts/production/assembler.js`, `tests/run-athlete-linking-evaluator-orphans.test.js`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/add_confirm_athlete_match_rpc.sql` providing `public.athlete_alias_component_nodes()` and atomic `public.confirm_athlete_match(p_evaluation_id, p_actor_id, p_notes, p_allow_override_rejected)`. The RPC pre-checks `public.rejected_athlete_aliases` across both clusters before inserting with `manual_override = true` (preventing silent un-rejection), inserts the sparse pairwise edge (`check_alias_type = 2`), closes the target evaluation, reverse `REVIEW_NEEDED` row(s), and any other `REVIEW_NEEDED` row whose endpoints now share the same connected component, and enqueues all cluster nodes in `public.athlete_shard_queue`.
  - Updated `scripts/production/run-athlete-linking-evaluator.js` with Union-Find connected-component indexing (`buildAliasComponentIndex()`, `dedupeCandidatesByComponent()`) to close redundant already-connected `PENDING`/`REVIEW_NEEDED` evaluations and collapse intra-cluster candidates so matching already-linked `{A, B}` counts as one cluster candidate rather than a competing homonym tie.
  - Updated `scripts/production/assembler.js` meet-shard query (`has_usaw_alias`, `has_iwf_alias`) to traverse connected components recursively via `WITH RECURSIVE` over `public.athlete_aliases`.
  - Added unit tests for connected-component resolution and deduplication in `tests/run-athlete-linking-evaluator-orphans.test.js`.

## [Fixed] - 2026-12-19 (Eastern Standard Time)

- **Allow `VERIFY_NO_CHANGE` on Closed or Missing Linked Issue Tickets in `public.resolve_alias_review` (`migrations/allow_verify_no_change_on_closed_ticket.sql`, `tests/alias-review-resolution.sql`, `SCHEMA.md`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/allow_verify_no_change_on_closed_ticket.sql` introducing `v_ticket_open` in `public.resolve_alias_review()` so `p_action = 'VERIFY_NO_CHANGE'` resolves `PENDING` `public.admin_review_queue` rows even when their linked `public.issue_tickets` / `public.issue_ticket_items` pair is already closed (`resolved` / `verified_no_change`) or missing, skipping ticket updates and `public.issue_ticket_events` inserts while recording `ticket_update_skipped: true` in `evidence->'alias_resolution'`.
  - Preserved strict open-ticket enforcement for `APPROVE_SEPARATION`.
  - Added integration test assertions in `tests/alias-review-resolution.sql` (section 15) and updated `SCHEMA.md`.

- **Grant `service_role` Write Privileges on `public.rejected_athlete_aliases` (`migrations/grant_rejected_athlete_aliases_service_role.sql`)**:
  - Added owner-run Structured Query Language (SQL) migration granting `SELECT, INSERT, UPDATE, DELETE` on `public.rejected_athlete_aliases` to `service_role` so administrative Application Programming Interface (API) routes using the service-role client (such as `REJECT_BLACKLIST`) can insert and manage rejected pair entries.
  - Confirmed no sequence grant is required (composite primary key) and Row-Level Security (RLS) remains enabled with `PUBLIC`, `anon`, and `authenticated` revoked.
  - Updated `SCHEMA.md` privilege documentation.

- **Respect `public.rejected_athlete_aliases` & Preserve `admin_resolution` in Athlete Linking Evaluator (`scripts/production/run-athlete-linking-evaluator.js`)**:
  - Preloaded `public.rejected_athlete_aliases` (`federation_a`, `entity_id_a`, `federation_b`, `entity_id_b`) once per run via `buildRejectedAliasLookup()` and indexed pairs symmetrically in both directions (`A → B` and `B → A`), merging matching rejected target identifiers into `rejectedCandidateIds` before evaluation Steps A–D.
  - Added `mergeEvidenceBreakdown()` and applied it across all three `UPDATE` branches (`MATCHED`, `REVIEW_NEEDED`, `VETTED_ISOLATED`) so `evidence_breakdown.admin_resolution` is preserved in the JavaScript Object Notation Binary (JSONB) column alongside `rejected_candidate_ids` instead of being wiped by wholesale object replacement.
  - Exported `buildRejectedAliasLookup` and `mergeEvidenceBreakdown`.

## [Changed] - 2026-12-19 (Eastern Standard Time)

- **Open Weightlifting Competition Management System (OWLCMS) Host Subdivision Fields, Federation Short Codes & Organizational Semantics (`migrations/add_owlcms_host_subdivision_and_short_codes.sql`, `scripts/production/owlcms-geocoder.js`, `scripts/production/owlcms-importer.js`, `scripts/production/backfill-owlcms-host-subdivisions.js`, `OWLCMS_DATA_MODEL.md`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/add_owlcms_host_subdivision_and_short_codes.sql` adding `host_subdivision_code` (International Organization for Standardization (ISO) 3166-2) and `host_subdivision_name` to `public.owlcms_meets`, backfilling `public.federation_registry.short_code` strictly from verified primary entries in `public.federation_localizations` (including `FHQ` for `Fédération d'haltérophilie du Québec`), and remediating historical federation/organizer conflation on Meets 2, 3, 4, and 15.
  - Updated `scripts/production/owlcms-geocoder.js` to extract administrative subdivision metadata and added `reverseGeocodeSubdivision()` via OpenStreetMap (OSM) Nominatim.
  - Updated `scripts/production/owlcms-importer.js` to eliminate reciprocal federation/organizer fallbacks and persist verified `host_subdivision_code` / `host_subdivision_name`.
  - Added conservative historical backfill script `scripts/production/backfill-owlcms-host-subdivisions.js` and documented the finalized frontend field contract in `OWLCMS_DATA_MODEL.md`.

## [Added] - 2026-12-18 (Eastern Standard Time)

- **Open Weightlifting Competition Management System (OWLCMS) Administrative Review Queue, Pure Diff Engine & Atomic Apply/Rollback (`migrations/add_owlcms_review_queue.sql`, `scripts/production/lib/owlcms-review-diff.js`, `tests/owlcms-review-diff.test.js`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/add_owlcms_review_queue.sql` introducing `public.owlcms_meets.revision_version`, service-role-only staging table `public.owlcms_review_requests` (with partial unique index `uq_owlcms_review_pending` preventing redundant pending requests for identical or revised exports), append-only `public.owlcms_review_audit`, and transactional PostgreSQL Remote Procedure Calls (RPCs) `public.apply_owlcms_review_request()`, `public.rollback_owlcms_review_request()`, and `public.reject_owlcms_review_request()` with forward Year-to-Date (YTD) analytics recomputation.
  - Added pure diff and mutation-builder module `scripts/production/lib/owlcms-review-diff.js` distinguishing metadata backfills, result corrections, added athletes, ambiguous matches, and non-destructive omissions, with `previewDigest` binding.
  - Added Jest unit tests in `tests/owlcms-review-diff.test.js`.

## [Added] - 2026-12-16 (Eastern Standard Time)

- Added International Weightlifting Federation (IWF) archive coverage, a latest imported competition function, official publication discovery and source snapshots for revision comparisons. The [frontend contract](docs/IWF_RESULTS_DISCOVERY.md) describes administrative access and incomplete scans.

## [Fixed] - 2026-12-16 (Eastern Standard Time)

- The cross-federation athlete linker now reports rejected, approved, and pending candidates separately. Its review summary counts only successful inserts and reports zero newly staged pairs during dry runs.
- Forwarded IWF dry-run, force, athlete and limit options to the importer. A dated event link now supports importing a newly discovered competition without a cached year file.

- **Emit Per-Source `historical_names` Entries in Athlete Shards (`scripts/production/assembler.js`)**:
  - Updated `buildHistoricalNamesByShard()` in `scripts/production/assembler.js` to deduplicate `historical_names` per `(source, normalized_name)` rather than globally across sources. When linked USA Weightlifting (USAW) and Open Weightlifting Competition Management System (OWLCMS) profiles share a name (e.g., `"Kristen Pearn"` on International Weightlifting Federation (IWF) athlete `/athlete/iwf/22166`), both `{ source: "usaw" }` and `{ source: "owlcms" }` entries are now emitted so toggling USAW off while keeping OWLCMS on still renders the OWLCMS alternate name.

## [Added] - 2026-12-15 (Eastern Standard Time)

- **Canonical Display Name Selection, Typo Suppression on `public.athlete_aliases`, and Non-USA Weightlifting (USAW) Name Typo Resolution (`migrations/add_canonical_display_name_and_non_usaw_name_typo_rpc.sql`, `scripts/production/assembler.js`, `tests/assembler-historical-names.test.js`, `SCHEMA.md`)**:
  - Added owner-run Structured Query Language (SQL) migration `migrations/add_canonical_display_name_and_non_usaw_name_typo_rpc.sql` adding `canonical_display_name` (`TEXT`, non-empty check) and `suppress_alternate_name` (`BOOLEAN NOT NULL DEFAULT false`) to `public.athlete_aliases`, surfacing both in `public.alias_review_snapshot()`, and adding the transactional Remote Procedure Call (RPC) `public.resolve_name_typo_review()` for Open Weightlifting Competition Management System (OWLCMS) and International Weightlifting Federation (IWF) `data_hygiene_typo` reviews (standalone or clustered) with automatic `public.athlete_shard_queue` enqueuing and linked `public.issue_tickets` lifecycle updates.
  - Updated `scripts/production/assembler.js` (`resolveClusterNamePolicy()`, `buildHistoricalNamesByShard()`, `generateAthlete()`) to honor `public.athlete_aliases` canonical name/suppression policies and resolved OWLCMS/IWF `data_hygiene_typo` reviews (most recent administrator decision wins), ensuring compiled `athlete_name` / federation display names and `historical_names` suppressions survive OWLCMS re-uploads and IWF re-scrapes.
  - Added Jest unit tests in `tests/assembler-historical-names.test.js` covering `SUPPRESS_TYPO` (`Thierry Gauthier` `#3518`/`#2925`), `SHOW_ALTERNATE`, standalone IWF/OWLCMS `data_hygiene_typo` re-scrape immunity, and precedence over older alias overrides.

- **Universal Federation-Agnostic Athlete Shard Rebuilder (`scripts/production/rebuild-athlete-shards.js`, `scripts/production/lib/admin-script-worker.js`)**:
  - Added `scripts/production/rebuild-athlete-shards.js` supporting `--federation=<all|usaw|iwf|owlcms>`, `--ids=<id1,id2,...>`, `--clusters-only`, `--refresh-benchmarks`, `--dry-run`, and `--limit=<n>`, reusing a single PostgreSQL client with connected-component alias deduplication and emitting `__SHARD_REBUILD_SUMMARY_JSON__:`.
  - Registered `rebuild_athlete_shards` in `SCRIPT_REGISTRY` in `scripts/production/lib/admin-script-worker.js` for allowlisted execution from `public.admin_script_runs`.

- **Federation-Attributed `memberships` Array in Compiled Open Weightlifting Competition Management System (OWLCMS) Athlete Shards (`scripts/production/assembler.js`)**:
  - Added `owlcms_memberships_agg` CTE in `generateAthlete()` across `all_owlcms_internal_ids`, joining `owlcms_lifters.membership_federation_id` (with issuing-federation fallback from `owlcms_meets`) against `public.federation_registry` and `public.federation_localizations` to emit a deduplicated `memberships` array (`federation_id`, `federation_name`, `federation_code`, `membership_number`, `status: null`) without affecting `linked_usaw_id`.

- **Open Weightlifting Competition Management System (OWLCMS) Population Stats & Historical Benchmarks + Dynamic `END_YEAR` (`scripts/production/generate-population-stats.js`, `scripts/production/generate-historical-benchmarks.js`, `scripts/production/assembler.js`)**:
  - Added `owlcms` as a third benchmark source in `generate-population-stats.js` and `generate-historical-benchmarks.js` (joining `owlcms_meet_results` with `owlcms_meets` and aliasing attempt/date columns), guarded `consistencyScore` against empty `totals`, and replaced hardcoded `END_YEAR = 2026` with `new Date().getFullYear()`.
  - Added `owlcms` entries to `population_percentiles` and `historical_stats` in `scripts/production/assembler.js`.

## [Fixed] - 2026-12-15 (Eastern Standard Time)

- **Emit `federation_short_code` on `owlcms_results[]` & Guard Signed Numeric `team.id` Hashes (`scripts/production/assembler.js`, `scripts/production/owlcms-importer.js`, `migrations/cleanup_owlcms_numeric_club_hashes_and_update_search_view.sql`)**:
  - Added `federation_short_code` (resolved via `owlcms_meets.federation_id -> federation_registry.short_code` with active `federation_localizations.acronym` fallback) to every `owlcms_results[]` row in `scripts/production/assembler.js` so Competition Results tables display `FHQ` / `WCH` / `USAW`.
  - Guarded `club_name` in `scripts/production/assembler.js`, `scripts/production/owlcms-importer.js`, and `public.v_owlcms_search_index_athletes` against signed/unsigned numeric Open Weightlifting Competition Management System (OWLCMS) Version 1 `team.id` hashes (`^-?[0-9]+$`, e.g., `-773509932`), and added owner-run cleanup migration `migrations/cleanup_owlcms_numeric_club_hashes_and_update_search_view.sql`.

- **Eliminate Bogus `'USA'` Country Fallback on Non-USA Weightlifting (USAW) Shards & Synchronize Chronological Open Weightlifting Competition Management System (OWLCMS) Club / Federation Search Metadata (`scripts/production/assembler.js`, `scripts/production/owlcms-importer.js`, `migrations/sync_owlcms_lifters_latest_club_country_and_search_view.sql`, `tests/assembler-owlcms-category.test.js`, `SCHEMA.md`)**:
  - Removed the unconditional `|| 'USA'` / `'United States'` fallback in `scripts/production/assembler.js` (`resolveShardCountry()`), restricting `'USA'` defaulting strictly to profiles with a non-null `usaw_internal_id` and resolving `owlcms_country_code` across `owlcms_lifters`, chronologically latest `owlcms_meet_results`, and issuing `federation_registry.country_code` (fixing `United States of America (USA) • Canada (CAN)` on Quebec athletes such as Leïla Molnar, Fédération d'haltérophilie du Québec (`FHQ`) `#8645`).
  - Extended per-result `club_name` resolution in `assembler.js` to include non-delegation `owlcms_meet_teams` team names, emitted top-level `membership_federation_code` and `recent_club` on compiled shards, and updated `scripts/production/owlcms-importer.js` to keep `owlcms_lifters.club_name` synchronized to the chronologically latest competition on lifter reuse.
  - Added owner-run Structured Query Language (SQL) migration `migrations/sync_owlcms_lifters_latest_club_country_and_search_view.sql` backfilling `owlcms_lifters.club_name` (from latest meet) and missing `owlcms_lifters.country_code`, and creating `public.v_owlcms_search_index_athletes` (`SECURITY INVOKER`) pre-resolving `membership_federation_code` (`COALESCE(short_code, active federation_localizations.acronym)` -> `'FHQ'`), chronological `recent_club` (`'Les Géants'`), `all_clubs`, and `country_code` (`'CAN'`).
  - Added Jest unit tests for `resolveShardCountry()` in `tests/assembler-owlcms-category.test.js`.

- **Open Weightlifting Competition Management System (OWLCMS) Shard `owlcms_athlete_name` & Toggle-Gated `historical_names` (`scripts/production/assembler.js`, `tests/assembler-historical-names.test.js`)**:
  - Updated `scripts/production/assembler.js` so `owlcms_athlete_name` emits the OWLCMS profile's own name (overridden when an explicit administrator `canonical_display_name` exists on the cluster) and `buildForSource('owlcms')` anchors OWLCMS shard `historical_names` on `owlcms_athlete_name`—omitting itself and emitting linked International Weightlifting Federation (IWF) / USA Weightlifting (USAW) names with `source: 'iwf' | 'usaw'` for toggle-gated display.
  - Added regression test coverage in `tests/assembler-historical-names.test.js` for `Isabella Brown` (`owlcms-2696`) ↔ `BROWN Isabella Janay Macmillan` (`iwf-18463`).

- **Prevent International Weightlifting Federation (IWF) `name + country` Fallback From Colliding Across Distinct `iwf_lifter_id`s (`scripts/production/iwf-lifter-manager.js`)**:
  - Updated `findOrCreateLifter()` in `scripts/production/iwf-lifter-manager.js` so that when an incoming athlete has a non-null `iwf_lifter_id`, Step 2 (`name + country` fallback) excludes existing rows that already carry a different non-null `iwf_lifter_id` and blocks attaching to legacy `iwf_lifter_id IS NULL` rows with a conflicting `birth_year`, ensuring new athletes (e.g., `NGUYEN Thi Van`, IWF ID `10482`, born `1999`) create their own `iwf_lifters` row instead of merging onto a homonym (`9510`, born `1998`).

- **Populate `age_category`, Normalized `weight_class`, and Per-Result `club_name` on `owlcms_results` in Athlete Shards (`scripts/production/assembler.js`, `tests/assembler-owlcms-category.test.js`)**:
  - Added `parseOwlcmsCategory()` to parse composite Open Weightlifting Competition Management System (OWLCMS) `category` strings (space- and underscore-separated Senior/Junior/Youth/U-age/Masters/Quebec school codes, `>` / `+` super-heavyweights, and `999` sentinels) into canonical `age_category` and `weight_class` (`"77kg"`, `"110+kg"`, or `null`) while preserving raw `category`.
  - Added per-result `club_name` (`COALESCE(NULLIF(BTRIM(r.raw_payload->>'club'), ''), ol_r.club_name)`) to `owlcms_results_agg` in `scripts/production/assembler.js`, with Jest unit tests in `tests/assembler-owlcms-category.test.js`.

- **Preserve Alternate Names in `historical_names` for Intra-Open Weightlifting Competition Management System (OWLCMS) Linked Profiles (`scripts/production/assembler.js`, `tests/assembler-historical-names.test.js`)**:
  - Updated `summarizeFederationNames()` and `buildHistoricalNamesByShard()` in `scripts/production/assembler.js` to skip punctuation-stripping `isMinorClericalTypo()` folding for `source === 'owlcms'`, preserving hyphen/punctuation alternate names (e.g., `"Aizen Alexandre Villeneuve"` alongside `"Aizen-Alexandre Villeneuve"`) via whitespace-normalized case-insensitive comparison and emitting them with `source: 'owlcms'`, `kind: 'federation_name'`.
  - Added `owlcms_cluster_names` aggregation across `all_owlcms_internal_ids` in `generateAthlete()` so distinct verbatim `owlcms_lifters.athlete_name` values across an alias cluster are preserved even for 0-result cluster members.
  - Added Jest unit test coverage in `tests/assembler-historical-names.test.js`.

## [Fixed] - 2026-12-14 (Eastern Standard Time)

- **Intra-Open Weightlifting Competition Management System (OWLCMS) Symmetrical Evaluation Queueing & Canonical Pairwise Ordering (`scripts/production/run-athlete-linking-evaluator.js`, `scripts/production/owlcms-importer.js`)**:
  - Canonicalized intra-federation alias inserts (`IWF ↔ IWF`, `OWLCMS ↔ OWLCMS`) in `scripts/production/run-athlete-linking-evaluator.js` to `(Math.min(a, b), Math.max(a, b))` so reversed pairs cannot duplicate under concurrent runs.
  - Added homonym-safe multi-duplicate auto-linking (`checkIntraOwlcmsMultiMatchSafety`) for `OWLCMS → OWLCMS` ties (`>= 2` exact-match profiles scoring `>= 80%`) so athletes with 3+ separate OWLCMS meet profiles auto-link when no conflicting non-Jan-1 `exact_birth_date` and no shared `meet_id` exist, instead of flooding `REVIEW_NEEDED`.
  - Added `--status=<STATUS>` filtering to `scripts/production/run-athlete-linking-evaluator.js` and updated `extractCountryCode()` in `scripts/production/lib/athlete-evaluator-engine.js` to validate against canonical International Olympic Committee (IOC) country codes so 3-character club abbreviations (`CHM`, `UPT`, `OUT`, `RIS`, `F-V`, `G-B`) never trigger false country-divergence penalties.
  - Added `CORE_FEDERATION_UUIDS.OWLCMS` to post-insert evaluation queueing in `scripts/production/owlcms-importer.js` (and paired frontend `lib/owlcms/lifterResolver.ts`), and enabled `OWLCMS → OWLCMS` / `IWF → IWF` backfill seeding in `weightlifting-frontend/app/api/admin/pipeline/seed-backfill/route.ts` and `app/components/owlcms/HistoricalBackfillDialog.tsx`.

- **Open Weightlifting Competition Management System (OWLCMS) Federation-Scoped Membership Deduplication & Strict International Olympic Committee (IOC) Country Resolution (`scripts/production/owlcms-importer.js`, `migrations/add_owlcms_membership_federation_and_country_cleanup.sql`, `migrations/consolidate_duplicate_owlcms_lifters_by_federation_membership.sql`, `migrations/verify_owlcms_dedup_and_country_cleanup.sql`)**:
  - Updated `scripts/production/owlcms-importer.js` (and paired frontend upload/quarantine routes in `weightlifting-frontend/lib/owlcms/lifterResolver.ts`, `app/api/owlcms/upload/route.ts`, and `app/api/owlcms/pending/action/route.ts`) to resolve the issuing federation (`organizer_federation_id` when `level = 'regional_state_wso'`, else `federation_id` when `level IN ('national', 'regional_state_wso')`) and reuse existing `public.owlcms_lifters` rows when `(membership_federation_id, membership_number, gender, birth_year)` matches and diacritic/punctuation-normalized names are compatible (token overlap >= 0.5), with non-destructive enrichment of missing `exact_birth_date` and `country_code`.
  - Replaced raw fallback `federationCodes` → `country_code` assignment with strict International Olympic Committee (IOC) 3-letter token resolution (`resolveOwlcmsCountryCode`), splitting comma-separated values (e.g., `"AUS,QLD"` -> `"AUS"`) and dropping non-IOC provincial/record codes (`"QC"`, `"QCM"`, `"IWF,PanAm,CWF,WCH,FHQ"`).
  - Added owner-run Structured Query Language (SQL) migrations to add and backfill `owlcms_lifters.membership_federation_id`, clean polluted `country_code` rows, and transactionally consolidate existing safe duplicate `owlcms_lifters` clusters while re-pointing and deduplicating `public.owlcms_meet_results` and `public.athlete_aliases`.

## [Changed] - 2026-12-13 (Eastern Standard Time)

- **Atomic Multi-Link `public.resolve_alias_review` & Multi-Federation Snapshot Profile Enrichment (`migrations/add_multi_link_resolve_alias_review_and_snapshot_profiles.sql`, `tests/alias-review-resolution.sql`, `SCHEMA.md`)**:
  - Upgraded `public.resolve_alias_review` to accept `p_selected_alias_ids UUID[]` alongside backward-compatible `p_selected_alias_id UUID`, coalescing and pre-validating all selected edges under deterministic `FOR UPDATE` locks before deleting any alias so partial deletions never commit.
  - Aggregated `removed_aliases`, `removed_count`, deduplicated `affected_entities` (`usaw`, `iwf`, `owlcms`), unique `shards_enqueued`, and total `evaluations_blacklisted` in both `evidence->'alias_resolution'` and the returned JavaScript Object Notation Binary (JSONB) payload (preserving `removed_alias` and `result` when count = `1`).
  - Enriched `public.alias_review_snapshot()` with `iwf_profiles` (`db_lifter_id`, `iwf_lifter_id`, `athlete_name`, `gender`, `birth_year`, `country_code`) and `owlcms_profiles` (`lifter_id`, `athlete_name`, `gender`, `birth_year`, `country_code`, `club_name`, `membership_number`), extended `tests/alias-review-resolution.sql`, and updated `SCHEMA.md`.

- **Multi-Federation Alias Review Snapshotting & Manual Ticket Staging (`migrations/extend_alias_review_multifederation_and_manual_staging.sql`, `tests/alias-review-resolution.sql`, `SCHEMA.md`)**:
  - Updated `public.snapshot_alias_review()` so `BEFORE INSERT` snapshotting on `public.admin_review_queue` routes `primary_entity_id` and `candidate_entity_id` into USA Weightlifting (USAW), International Weightlifting Federation (IWF), or Open Weightlifting Competition Management System (OWLCMS) seed arrays based on `primary_entity_type` and `candidate_entity_type` (`usaw_lifters`, `iwf_lifters`, `owlcms_lifters`).
  - Updated `public.resolve_alias_review()` to accept any open linked `public.issue_tickets` / `public.issue_ticket_items` pair regardless of `target_data_source`, `target_entity_type`, or `issue_category`, and to allow resolving standalone manually staged `alias_decouple_review` rows without a linked ticket.
  - Extended `tests/alias-review-resolution.sql` with International Weightlifting Federation (IWF)-seeded snapshot, non-`combined_same_name_athletes` ticket resolution, and standalone review resolution test cases, and updated `SCHEMA.md`.

- **International Weightlifting Federation (IWF) `--sync-names` Performance, Diagnostics, & `manual_override` Decoupling (`scripts/production/iwf-database-importer.js`, `scripts/maintenance/refresh-iwf-verbatim-names.js`)**:
  - Decoupled verbatim athlete name updates from `manual_override = true` in both `--sync-names` (`scripts/production/iwf-database-importer.js`) and `scripts/maintenance/refresh-iwf-verbatim-names.js` so administrator-locked lift attempts/totals do not block verbatim name updates.
  - Batch-prefetched historical `iwf_meet_results` rows by `db_lifter_id` in chunked queries upfront during `--sync-names` (eliminating hundreds of sequential per-athlete queries per meet), switched name comparisons to case-sensitive equality so casing differences are restored verbatim, and logged full `previouslyResolved` review-queue details (`queue_id`, `status`, conflict source, and athlete identifiers) in both console output and `__IWF_SUMMARY_JSON__`.

- **Keyset Pagination & Primary-Key Disambiguation in Bulk Shard Re-Seed (`scripts/production/seed.js`, `scripts/production/assembler.js`, `scripts/production/verify-historical-names-shards.js`)**:
  - Added explicit `iwf_db_lifter_id` support to `generateAthlete()` in `scripts/production/assembler.js` alongside `usaw_lifter_id` so internal primary keys bypass ambiguous `iwf_lifter_id OR db_lifter_id` lookups.
  - Updated `scripts/production/seed.js` to pass `{ usaw_lifter_id: row.lifter_id }` in Pass 1 and `{ iwf_db_lifter_id: row.db_lifter_id }` in Pass 2 (eliminating numeric `lifter_id`/`membership_number` and `db_lifter_id`/`iwf_lifter_id` collisions that skipped live athletes during bulk re-seeding) and switched all three passes to keyset pagination (`WHERE id > $1 ORDER BY id ASC LIMIT $2`).
  - Added an opt-in `--repair` mode to `scripts/production/verify-historical-names-shards.js` to directly regenerate failing or corrupt shards and re-verify global invariants without requiring a full re-seed.

- **Verbatim International Weightlifting Federation (IWF) Athlete Name Preservation & Historical Refresh (`scripts/production/iwf-lifter-manager.js`, `scripts/production/iwf-results-importer.js`, `scripts/maintenance/refresh-iwf-verbatim-names.js`, `tests/iwf-verbatim-names.test.js`)**:
  - Updated `normalizeName()` in `scripts/production/iwf-lifter-manager.js` to stop reordering `"LASTNAME Firstname"` tokens or moving suffixes, preserving exact International Weightlifting Federation (IWF) token order and casing verbatim (only collapsing repeated whitespace and stripping parenthesized 3-letter country code artifacts such as `(USA)` without stripping legitimate 3-letter surnames).
  - Added order-independent token-permutation matching (`getTokenSetKey()`) in `findOrCreateLifter()` so verbatim scraped names match legacy reordered `iwf_lifters` rows without creating duplicate profiles during transition, and updated `syncExistingLifterMetadata()` to perform case-sensitive comparisons.
  - Updated `mapAthleteToResultRecord()` in `scripts/production/iwf-results-importer.js` to store each competition's verbatim scraped name on `iwf_meet_results.lifter_name`.
  - Added the default-dry-run historical refresh script `scripts/maintenance/refresh-iwf-verbatim-names.js` (supporting `--event-id`, `--year`, `--from-year`/`--to-year`, `--offset`, `--limit`, `--live`) to re-scrape International Weightlifting Federation (IWF) events, restore verbatim `iwf_meet_results.lifter_name` per meet (respecting `manual_override = true`), and sync `iwf_lifters.athlete_name` from each lifter's chronologically latest competition, with Jest unit tests in `tests/iwf-verbatim-names.test.js`.

## [Fixed] - 2026-12-12 (Eastern Standard Time)

- **Chronological `historical_names` Date Normalization & Per-Federation Source/Kind Attribution in Athlete Static Shards (`scripts/production/assembler.js`, `tests/assembler-historical-names.test.js`, `scripts/production/verify-historical-names-shards.js`)**:
  - Replaced raw string date comparisons in `scripts/production/assembler.js` with a Coordinated Universal Time (UTC) calendar-validated parser (`parseResultDateToIso`) that parses International Weightlifting Federation (IWF) `"Mon DD, YYYY"` strings, International Organization for Standardization (ISO) `YYYY-MM-DD` dates, and alternate formats before computing `first_seen`/`last_seen` bounds, normalizing all `historical_names` dates to International Organization for Standardization (ISO) `YYYY-MM-DD` and enforcing `first_seen <= last_seen` and `start_year <= end_year`.
  - Refactored `historical_names` generation into `buildHistoricalNamesByShard()`, computing name variants separately per federation (`usaw`, `iwf`, Open Weightlifting Competition Management System (`owlcms`)), tagging every entry with explicit `source` (`'usaw' | 'iwf' | 'owlcms'`) and `kind` (`'former' | 'federation_name'`), suppressing case-only and whitespace-only cross-federation differences, honoring resolved/approved `public.admin_review_queue` `display_former_name` overrides, and generating shard-specific `historical_names` in `writeFile()` so International Weightlifting Federation (IWF) and Open Weightlifting Competition Management System (OWLCMS) shards never emit their own primary display name in `historical_names`.
  - Added `lifter_name` to `owlcms_results_agg` via `owlcms_lifters`, added Jest unit tests in `tests/assembler-historical-names.test.js`, and added the read-only post-rebuild shard verifier `scripts/production/verify-historical-names-shards.js`.

## [Added] - 2026-12-12 (Eastern Standard Time)

- **Transactional Alias Separation Reviews, Multi-Link `internal_id` Exposure, and Proactive Conflict Alerts**:
  - Finalized the owner-run Structured Query Language (SQL) migration `migrations/add_alias_review_resolution.sql` to accept `external_profile_link` reports, stage combined-athlete reports across all athlete-level target types (`external_profile_link`, `athlete_profile`, `athlete_name`, `athlete_metadata`), snapshot connected `usaw_profiles`, `alias_edges`, and `candidate_alias_id`, enrich `usaw_transitive_collision` evidence with `proposing_linker` and `algorithm_version`, and resolve reviews transactionally via `public.resolve_alias_review` (`APPROVE_SEPARATION` / `VERIFY_NO_CHANGE`).
  - Added `public.rejected_athlete_aliases` to block automatic re-linking of separated pairs (while allowing explicit administrator `manual_override = true` to un-reject) and added the non-blocking `shared_membership_number` alert trigger on `public.usaw_lifters`.
  - Updated `scripts/production/assembler.js` so every USA Weightlifting (USAW) `external_links` entry includes `internal_id` alongside `url`, `lifter_id`, and `membership_number`, and added non-fatal `conflicting_shard_write` alerting during shard generation.
  - Updated `scripts/production/run-athlete-linking-evaluator.js` to honor broad blacklists on targeted runs, detect guard-blocked alias inserts, and preserve concurrent evaluation changes. Added Jest unit tests (`tests/run-athlete-linking-evaluator-orphans.test.js`, `tests/assembler-alias-alerts.test.js`), updated `tests/alias-review-resolution.sql`, and documented the contract in `SCHEMA.md` and `ARCHITECTURE.md`.

## [Added] - 2026-12-08 (Eastern Standard Time)

- **Universal Event-Driven Admin Script Queue via PostgreSQL `LISTEN`/`NOTIFY` (`migrations/create_admin_script_runs_table.sql`, `scripts/production/lib/admin-script-worker.js`, `scripts/production/owlcms-event-daemon.js`, `tests/admin-script-worker.test.js`, `ARCHITECTURE.md`, `SCHEMA.md`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration (`migrations/create_admin_script_runs_table.sql`) creating `public.admin_script_runs` with Discretionary Access Control (DAC) grants, Row-Level Security (RLS) policies (`service_role` + `public.is_admin(auth.uid())`), and `trigger_notify_admin_script_run_event` publishing PostgreSQL `NOTIFY` events on channel `admin_script_run_event` whenever a job is `QUEUED`.
  - Built `scripts/production/lib/admin-script-worker.js` with a strict hardcoded `SCRIPT_REGISTRY` allowlist (`audit_meet_differentials`, `unified_scraper`, `verify_homonym_splits`, `execute_homonym_splits`, `consolidate_duplicate_profiles`, `scan_usaw_name_changes`, `iwf_scraper`), per-script Command-Line Interface (CLI) flag validation (`shell: false`), atomic `FOR UPDATE SKIP LOCKED` claiming, 1-at-a-time sequential execution (protecting Chromium Random-Access Memory (RAM) on the Coolify host), 2-second live `console_logs` flushing, structured `__*_SUMMARY_JSON__:` parsing, 30-minute timeout guard, and stale-run startup recovery.
  - Wired `LISTEN admin_script_run_event` and startup catch-up into `scripts/production/owlcms-event-daemon.js`, added Jest unit tests in `tests/admin-script-worker.test.js`, and documented the table and listener channel in `SCHEMA.md` and `ARCHITECTURE.md`.

- **Event-Driven Cross-Federation Drain Queue via PostgreSQL `LISTEN`/`NOTIFY` (`migrations/add_cross_federation_drain_queue_trigger.sql`, `scripts/production/lib/cross-federation-drain-worker.js`, `scripts/production/owlcms-event-daemon.js`, `tests/cross-federation-drain-worker.test.js`, `ARCHITECTURE.md`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration (`migrations/add_cross_federation_drain_queue_trigger.sql`) adding `'QUEUED'` to `public.cross_federation_drain_runs.status`, adding `started_at` and `orphans_pruned` columns plus a partial `QUEUED` index, and attaching `trigger_notify_cross_federation_drain_event` to publish PostgreSQL `NOTIFY` events on channel `cross_federation_drain_event` so deployed Vercel Admin User Interface (UI) routes can enqueue drains without spawning local child processes.
  - Built `scripts/production/lib/cross-federation-drain-worker.js` to atomically claim `QUEUED` runs (`FOR UPDATE SKIP LOCKED`), spawn `scripts/production/run-athlete-linking-evaluator.js` with validated Command-Line Interface (CLI) flags and a 15-minute timeout guard, flush live `console_logs` periodically while `RUNNING`, parse `__ATHLETE_EVALUATOR_SUMMARY_JSON__` (including `orphansPruned`), and recover stale `RUNNING` rows on daemon startup.
  - Wired `LISTEN cross_federation_drain_event` and startup catch-up into `scripts/production/owlcms-event-daemon.js` (also reusing the existing connection pool on reconnects), added Jest unit tests in `tests/cross-federation-drain-worker.test.js`, and updated `ARCHITECTURE.md` Section 5.4.

## [Fixed] - 2026-12-07 (Eastern Standard Time)

- **Orphaned Evaluation Pruning & Lifter-Deletion Hygiene in `public.athlete_linking_evaluations` (`scripts/production/run-athlete-linking-evaluator.js`, `tests/run-athlete-linking-evaluator-orphans.test.js`, `migrations/add_athlete_linking_evaluations_orphan_cleanup_triggers.sql`)**:
  - Updated `scripts/production/run-athlete-linking-evaluator.js` with `lookupAthleteProfileById()` and `handleMissingSourceEvaluation()` to distinguish authoritative missing-source rows (`usaw_lifters`, `iwf_lifters`, `owlcms_lifters`) from transient database errors or unsupported federations, deleting confirmed orphaned rows in live mode, previewing without mutation in `--dry-run` mode, and emitting `orphansPruned` in console output and `__ATHLETE_EVALUATOR_SUMMARY_JSON__`.
  - Added Jest unit tests in `tests/run-athlete-linking-evaluator-orphans.test.js` verifying live pruning, dry-run preview, transient-error refusal, unsupported-federation refusal, and USA Weightlifting (USAW) fallback lookups.
  - Prepared an owner-run Structured Query Language (SQL) migration (`migrations/add_athlete_linking_evaluations_orphan_cleanup_triggers.sql`) installing `AFTER DELETE` triggers on `public.usaw_lifters`, `public.iwf_lifters`, and `public.owlcms_lifters` (via `public.cleanup_athlete_linking_evaluations_on_lifter_delete()`) to delete orphaned source rows and re-queue `REVIEW_NEEDED` rows whose target athlete was deleted, paired with a one-time orphan cleanup sweep across USA Weightlifting (USAW), International Weightlifting Federation (IWF), and Open Weightlifting Competition Management System (OWLCMS).

## [Added] - 2026-12-07 (Eastern Standard Time)

- **End-User Issue Flagging, Ticketing, & Public Record Annotations Schema (`migrations/create_issue_ticketing_and_annotations_tables.sql`, `SCHEMA.md`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration establishing `public.issue_ticket_number_seq` (starting at `1001`, generating `OWL-1001` references) and four `public` tables: `public.issue_tickets`, `public.issue_ticket_items`, `public.issue_ticket_events`, and `public.public_record_annotations`, supporting extensible lowercase source slugs (`^[a-z0-9_-]{2,32}$`), cross-source flagged items, hashed reusable lookup tokens, and future General Data Protection Regulation (GDPR) privacy requests (`ticket_type = 'privacy_request'` plus `'privacy_rectification'` and `'privacy_erasure'` item categories).
  - Attached `BEFORE UPDATE` triggers reusing `public.update_updated_at_column()` on `public.issue_tickets` and `public.public_record_annotations`, added partial indexes for active entity/parent annotation lookups and triage pagination, and kept all four tables decoupled from `public.athlete_shard_queue` and `public.meet_shard_queue`.
  - Applied Discretionary Access Control (DAC) table/sequence grants and Row-Level Security (RLS) policies revoking anonymous access on ticket tables while granting full `service_role` access, administrator access via `public.is_admin(auth.uid())`, and public read access exclusively to active (`is_active = true`) rows on `public.public_record_annotations`, and documented all tables in `SCHEMA.md`.

## [Added] - 2026-12-06 (Eastern Standard Time)

- **Read-Only USA Weightlifting (USAW) Meet Differential Auditor (`scripts/production/audit-meet-differentials.js`, `tests/audit-meet-differentials.test.js`)**:
  - Added a strictly read-only, shared-browser differential scanner comparing `public.usaw_meet_results` against live Sport80 meet results pages (`https://usaweightlifting.sport80.com/public/rankings/results/<meet_internal_id>`) across `--meet-ids`, `--year`, `--start-date`/`--end-date`, or paginated `--all` scopes (with `--limit`, `--offset`, `--counts-only`, and `--only-mismatches`).
  - Performs fast pagination count checks first, then paginates mismatched meets to emit exact row-level `missing_from_db`, `extra_in_db` (anchoring Sport80 matches to verified profiles and linking `duplicate_of_result`), `sport80_duplicate_rows`, and `scorecard_mismatches` arrays inside a single-line `__MEET_DIFF_SUMMARY_JSON__:` payload for Admin User Interface (UI) integration, with opt-in `--stage-review` to stage `duplicate_of_result` orphan pairs into `public.admin_review_queue` (`category = 'duplicate_profile'`), covered by Jest unit tests in `tests/audit-meet-differentials.test.js`.

- **Zero-Total Bomb-Out Duplicate Orphan Prevention in USA Weightlifting (USAW) Meet Importer (`scripts/production/database-importer.js`)**:
  - Updated `findOrCreateLifter()` to check `internal_id` first when provided, skip futile Tier 2 member-page verification on `total = 0` bomb-outs (which Sport80 member pages omit) when a single existing same-name lifter exists, and reuse that single existing lifter on Tier 2 soft-fail (aligned with `database-importer-custom.js`) instead of creating an unlinked fallback orphan `usaw_lifters` row.

- **Programmatic `duplicate_profile` Triage & Sport80-Verified Consolidation (`scripts/production/consolidate-duplicate-profiles.js`, `scripts/production/scan-usaw-name-changes.js`, `tests/consolidate-duplicate-profiles.test.js`)**:
  - Added `scripts/production/consolidate-duplicate-profiles.js` (default-safe `--dry-run`, explicit `--live`, `--bucket=all|A|B`, `--include-stale`) to triage and consolidate `PENDING` `category = 'duplicate_profile'` tickets in `public.admin_review_queue`.
  - Auto-consolidates **Bucket A** (empty zero-result orphan profiles sharing normalized name and `membership_number` with no `internal_id` conflict) and closes clean stale tickets (`--include-stale`) where one `lifter_id` was already removed and a single survivor remains.
  - Enforces mandatory live Sport80 member-page verification for **Bucket B** (both `usaw_lifters` rows hold `usaw_meet_results`), comparing Sport80 history directly against every scorecard on both OwlAnalytics profiles before merging, while blocking any `total = 0` vs. `total > 0` or differing non-zero `(meet_id, weight_class)` collision and all **Bucket C** conflicts for manual review.
  - Preserves Sport80 `internal_id`, normalizes single-spaced `athlete_name`, migrates `public.athlete_aliases`, records Admin User Interface (UI)-compatible `evidence.merge_backup` and `evidence.sport80_verification`, marks resolved tickets `status = 'RESOLVED'`, and enqueues affected `public.athlete_shard_queue` and `public.meet_shard_queue` refreshes.
  - Updated `buildMemberCollisionReviewRecord()` in `scripts/production/scan-usaw-name-changes.js` with `compareCanonicalSurvivorPriority()` so future `duplicate_profile` tickets always stage the stronger profile (`internal_id` -> higher `usaw_meet_results` count -> lower `lifter_id`) as `candidate_entity_id`, with Jest unit test coverage in `tests/consolidate-duplicate-profiles.test.js`.
  - Wired non-blocking Step 9 into `scripts/maintenance/daily_scraper.js` (`--live --bucket=A --include-stale --repoint-stale`) right after `scan-usaw-name-changes.js` so empty orphans and stale tickets self-heal automatically while leaving Bucket B and Bucket C tickets untouched.

## [Fixed] - 2026-12-04 (Eastern Standard Time)

- **USA Weightlifting (USAW) Meet Re-Import Structured Summary Counters & Expanded `--dry-run` Preview (`scripts/meet-re-import/lib/smart-importer.js`, `scripts/meet-re-import/lib/detailed-orchestrator.js`, `scripts/unified-scraper/lib/engines/reimport-engine.js`)**:
  - Tracked `resultsScraped`, `resultsInserted` (net database row increase), and `resultsUpdated` (re-processed existing rows under `--force`) in `DetailedReImportOrchestrator.reImportMeet()`.
  - Populated `session.resultsScraped`, `session.inserted`, `session.updated`, `session.errors`, and `--dry-run` `session.dryRunActionsCount` in `ReImportEngine.run()` so `__USAW_SCRAPER_SUMMARY_JSON__` emits accurate JavaScript Object Notation (JSON) counts for frontend admin panel consumers.
  - Added read-only `--dry-run` diff preview support in `SmartImporter.importMissingAthletes()` and `ReImportEngine.run()` so `--mode=reimport --dry-run` prints each missing or forced athlete row (division, bodyweight, snatch, clean and jerk, total, club) plus downstream Weightlifting State Organization (WSO) backfill and shard-queue actions without writing to the database.

## [Fixed] - 2026-12-03 (Eastern Standard Time)

- **Cross-`internal_id` USA Weightlifting (USAW) Membership Collision Hardening, Paginated Duplicate Scanning, & Review Queue Classification (`scripts/production/execute-approved-homonym-splits.js`, `scripts/production/populate-admin-review-queue.js`, `scripts/production/athlete-csv-uploader.js`, `scripts/production/database-importer-custom.js`, `scripts/unified-scraper/lib/engines/wso-backfill-engine.js`, `scripts/production/scan-usaw-name-changes.js`, `tests/execute-approved-homonym-splits.test.js`)**:
  - Hardened Step 1 in `execute-approved-homonym-splits.js` to resolve split targets by `lifter_id`, `internal_id`, and `(athlete_name, membership_number)` before falling back to `collapsedLifterId` or `donorLifterId`, refusing to bind or overwrite `usaw_lifters.membership_number` when an `internal_id` or existing `membership_number` conflicts or belongs to another lifter with a distinct `internal_id`.
  - Updated `populate-admin-review-queue.js` to order homonym candidates deterministically by `lifter_id ASC` across single-space and double-space name variants, anchor `primary_entity_id` to `unidentifiedCompetitions` / `splits[0]` instead of arbitrary row order, match siblings by `internal_id` before `membershipNumber`, and share paginated duplicate-membership staging logic.
  - Hardened `athlete-csv-uploader.js` (Comma-Separated Values uploader) to normalize single-space and double-space name lookups, refuse single-match overwrites of existing non-null `membership_number` values (`HOMONYM_MEMBERSHIP_CONFLICT`), skip cross-lifter membership collisions (`MEMBERSHIP_COLLISION_SKIP`), and require `±5`-day `usaw_meet_results` corroboration before filling `NULL` membership numbers (`UNCORROBORATED_MEMBERSHIP_SKIP`).
  - Hardened `batchEnrichAthletes()` in `database-importer-custom.js` so bystander and target rows never overwrite an existing non-null `membership_number` with a differing scraped value or create a cross-`internal_id` membership collision when filling `NULL`, and normalized repeated whitespace across Tier 1 (`runBase64UrlLookupProtocol()`), Tier 1.5 (`extractInternalIdByClicking()`), and `batchEnrichAthletes()` so legacy double-spaced `usaw_meet_results.lifter_name` rows match Sport80 rankings cleanly.
  - Paginated `usaw_lifters` queries (`PAGE_SIZE = 1000`, `ORDER BY lifter_id ASC`) in `WsoBackfillEngine` (`--membership-duplicates`) and `scan-usaw-name-changes.js` so scans do not truncate at the 1,000-row PostgreSQL Representational State Transfer (PostgREST) cap.
  - Enhanced `scan-usaw-name-changes.js` (`buildMemberCollisionReviewRecord()`) to keep distinct-`internal_id` membership collisions inside `category = 'duplicate_profile'` while tagging `distinct_internal_id_collision: true`, `issue_type: 'membership_number_collision'`, `demographic_comparison`, `collision_warning`, and lowered `confidence_score` (`30` with demographic divergence, `45` without), plus regression unit tests in `tests/execute-approved-homonym-splits.test.js`.

## [Added] - 2026-12-02 (Eastern Standard Time)

- **Internal Identifier Duplicate Consolidation (`--internal-id-duplicates`), Admin Review Queue Staging, & Structured Summary Marker (`scripts/unified-scraper.js`, `scripts/unified-scraper/lib/shared-config.js`, `scripts/unified-scraper/lib/engines/wso-backfill-engine.js`)**:
  - Added `--internal-id-duplicates` mode to `scripts/unified-scraper.js --mode wso` with paginated `public.usaw_lifters` scanning (`PAGE_SIZE = 1000`), optional `--athlete-name` / `--max-results` scoping, and full `--dry-run` preview support.
  - Auto-merges whitespace/case/exact-name duplicate `usaw_lifters` rows sharing an `internal_id` with non-conflicting `membership_number` onto the canonical `lifter_id`, normalizing `usaw_meet_results.lifter_name` to the clean canonical name, migrating `public.athlete_aliases` (deduplicating collisions), deleting unique-constraint duplicate results, and deleting empty obsolete `usaw_lifters` rows.
  - Routes divergent-name and conflicting-`membership_number` `internal_id` collisions to `public.admin_review_queue` (`category = 'name_change_merge'` with `display_former_name: true`, or `'duplicate_profile'` with `display_former_name: false` when `membership_number` conflicts; `primary_entity_type = 'usaw_lifters'`, `candidate_entity_type = 'usaw_lifters'`, `confidence_score`, `primary_entity_id` = obsolete `lifter_id`, `candidate_entity_id` = canonical `lifter_id`, deduplicated against existing `PENDING` rows).
  - Emits `__USAW_SCRAPER_SUMMARY_JSON__:<single-line JSON>` at Command-Line Interface (CLI) session completion alongside existing human-readable summary lines for frontend Admin User Interface (UI) parsing.

## [Fixed] - 2026-12-02 (Eastern Standard Time)

- **Orphaned USA Weightlifting (USAW) Athlete Shard Garbage Collection & On-Demand Purge (`scripts/production/assembler.js`, `scripts/production/listener.js`)**:
  - Updated `generateAthlete()` in `scripts/production/assembler.js` to read `linked_usaw_id` from `/internal/{shard}/{lifter_id}.json.gz` before deleting or overwriting it, and added `reconcileOrphanedUsawMembershipShard()` so whenever a `usaw_lifters` row is deleted or its `membership_number` is changed/cleared, the old `/usaw/{shard}/{membership_number}.json.gz` shard is either rebuilt from a surviving `usaw_lifters` row owning that `membership_number` or purged so port `8888` returns `404`.
  - Extended `POST /refresh-athlete` on port `8889` (`scripts/production/listener.js`) to accept `usaw_lifter_id` alongside `usaw_id`, `iwf_id`, and `owlcms_id` and return `{ success, deleted, shards_written, shards_deleted }`.

- **Whitespace-Normalized Lifter Matching & Guarded Duplicate `internal_id` Consolidation (`scripts/unified-scraper/lib/engines/wso-backfill-engine.js`, `scripts/production/database-importer.js`, `scripts/production/database-importer-custom.js`)**:
  - Updated `findOrCreateLifter()` in both USA Weightlifting (USAW) importers (`database-importer.js`, `database-importer-custom.js`) to collapse repeated spaces via `.replace(/\s+/g, ' ').trim()`, query both single-spaced and legacy double-spaced variants case-insensitively (`ilike`), and compare names using whitespace-collapsed case-insensitive equality when matching by `internal_id`, preventing new `"First  Last"` vs `"First Last"` duplicate `usaw_lifters` rows.
  - Updated `hasDuplicateNames()` and `findLiftersWithSameName()` in `WsoBackfillEngine` to normalize whitespace across single-spaced and double-spaced variants and deduplicated repeated Tier 2 scrapes of the same `internal_id`.
  - Added `consolidateDuplicateInternalId()` in `WsoBackfillEngine` to safely merge duplicate `usaw_lifters` rows sharing a verified `internal_id` onto the canonical single-spaced `lifter_id` (only when normalized names match and `membership_number` values do not conflict, skipping divergent/conflicting rows for manual review).

- **Positive-Total-First Ordering & Direct Tier 2 Routing for `Total = 0` Results in Weightlifting State Organization (WSO) Backfill (`scripts/unified-scraper/lib/engines/wso-backfill-engine.js`)**:
  - Sorted `WsoBackfillEngine.run()` results so all `total > 0` rows are processed before zero/null-total rows, ensuring all homonym `usaw_lifters` rows and `internal_id` values are provisioned via Tier 1.5 before any `total = 0` result runs Tier 2 member-page verification.
  - Routed zero/null-total results directly to Tier 2 member-page verification across all same-name `usaw_lifters` rows and skipped redundant initial Tier 1, post-Tier-2 Tier 1 metadata, and Tier 1 Discovery division-rankings scrapes (which never list `total = 0` bomb-outs).

## [Fixed] - 2026-12-01 (Eastern Standard Time)

- **Single-Candidate Homonym Overwrite Guard & Provisioning in Tier 1 Backfill (`scripts/production/database-importer-custom.js`, `scripts/unified-scraper/lib/engines/wso-backfill-engine.js`)**:
  - Deferred `batchEnrichAthletes()` target `membership_number` writes whenever `potentialLifterIds.length > 1 || returnUnmatchedScraped` and removed the premature single-candidate `membership_number` write inside Tier 1.5 row-click extraction so no `usaw_lifters` row is mutated before `internal_id` is verified.
  - Added an `internal_id` mismatch guard in `runBase64UrlLookupProtocol()` for single-candidate lookups: when `usaw_lifters.internal_id` is already populated with a different value than the scraped `internal_id`, it refuses to overwrite the row and instead checks globally by `internal_id` or surfaces `{ isNewLifterCandidate: true }` when `returnUnmatchedScraped` is enabled.
  - Enabled `returnUnmatchedScraped = true` on `WsoBackfillEngine`'s single-candidate Tier 1 call and extracted `handleDiscoveredLifterFromTier1()` so single-candidate homonym discoveries provision a new `usaw_lifters` row and reassign the result instead of overwriting the existing athlete.

- **Membership Number Collision Decontamination, Post-Clearance Recovery, `--membership-duplicates` Activation, & Database-Term Logging in Weightlifting State Organization (WSO) Backfill (`scripts/unified-scraper/lib/engines/wso-backfill-engine.js`)**:
  - Added `clearCollidingMembershipNumber()` so whenever Tier 2 or Tier 1.5 verifies and persists a `membership_number` onto a `usaw_lifters` row, any other `usaw_lifters` row holding the same `membership_number` with a different (or `NULL`) `internal_id` has its stale `membership_number` cleared to `NULL` (with full `--dry-run` preview support), preventing colliding `/usaw/{shard}/{membership_number}.json.gz` shard overwrites.
  - Added `recoverMembershipForClearedLifters()` and `recoverMembershipForClearedLifter()` to automatically scan remaining `usaw_meet_results` rows (positive totals first, `date DESC`) one by one for any `usaw_lifters` row whose colliding `membership_number` was cleared, verifying against `Sport80 member/{internal_id}` when present and stopping immediately once a replacement `membership_number` is recovered and persisted.
  - Updated `queryIncompleteResults()` so `--membership-duplicates` activates the colliding-membership query path directly without requiring `--force` and bypasses the unresolved skip list.
  - Standardized all decontamination and mutation console logs to use explicit PostgreSQL table and column names (`usaw_lifters.lifter_id`, `usaw_meet_results.result_id`, `internal_id`, `membership_number`, `meet_id`) in place of ambiguous `"Lifter"` labels.

- **Dual-Date Matching Tolerance in Sport80 Homonym Verifier (`scripts/production/verify-homonym-splits-sport80.js`, `scripts/production/lib/homonym-sport80-matcher.js`, `tests/homonym-sport80-verifier.test.js`)**:
  - Updated `loadScorecardsForSiblings()` to preserve both `result_date` (`usaw_meet_results.date`) and `meet_date` (`usaw_meets.Date`) on loaded scorecards instead of discarding `usaw_meet_results.date` when `usaw_meets.Date` is present.
  - Updated `doesScorecardMatchSport80Row()` to pass the date check if Sport80's row date matches either `result_date` or `meet_date` within the existing `±14`-day standard window (`±30` days for Online Qualifiers), preventing false `PARTIAL` (`unmatched_scorecards`) failures when meet-level and result-level dates diverge.
  - Indexed `verifiedByMeetDate` across all candidate scorecard dates in `reconcileHomonymTicket()`, added `--only-status=<status>` filtering to `verify-homonym-splits-sport80.js` for targeted re-verification passes, and added unit test coverage in `tests/homonym-sport80-verifier.test.js`.

## [Added] - 2026-11-30 (Eastern Standard Time)

- **New Homonym Lifter Provisioning in Unified Scraper Weightlifting State Organization (WSO) Backfill (`scripts/production/database-importer-custom.js`, `scripts/unified-scraper/lib/engines/wso-backfill-engine.js`)**:
  - Added an opt-in `returnUnmatchedScraped` parameter to `runBase64UrlLookupProtocol()` so callers can receive newly discovered Sport80 `internal_id` records (or global `internal_id` matches across spelling variants) when all existing same-name candidates already own different `internal_id` values.
  - Extended `WsoBackfillEngine` (`--mode wso`) to recover `membership_number` from the newly discovered Sport80 member page, provision the new `public.usaw_lifters` row (or reassign to a globally matched `internal_id` row), update `public.usaw_meet_results` with the reassigned `lifter_id` and scraped metadata, and clean up orphaned zero-result duplicate profiles (with full `--dry-run` preview support).
  - Guarded `batchEnrichAthletes()` against writing `usaw_lifters.membership_number` onto an undisambiguated homonym profile when multiple candidates exist, deferring the membership number write until Tier 1.5 confirms or creates the true `lifter_id`.

## [Fixed] - 2026-11-30 (Eastern Standard Time)

- **Duplicate Scorecard Collision Handling & `lifter_id`-First Manual Triage in Homonym Split Execution (`scripts/production/execute-approved-homonym-splits.js`, `tests/execute-approved-homonym-splits.test.js`)**:
  - Added PostgreSQL unique constraint (`meet_results_unique_performance_key`, code `23505`) collision detection and full performance comparison (`meet_id`, `date`, `age_category`, `weight_class`, `body_weight_kg`, snatch attempts/best, clean and jerk attempts/best, and `total`) via a shared `applyResultReassignment()` helper used by both the Sport80-verified fast path and manually approved `PARTIAL` / `MISSING_INTERNAL_IDS` tickets.
  - When a target lifter already holds an identical performance row, the redundant donor row is deleted, its snapshot is recorded under `evidence.execution_summary.deduplicated_collisions`, and both athlete and meet shard refreshes are enqueued so the ticket resolves cleanly.
  - When a colliding row on the target lifter differs in lifts, bodyweight, or total, execution fails safely without deleting any row and emits a field-by-field diff summary; `--dry-run` proactively previews both exact-duplicate deduplications and differing collisions.
  - Updated the manually approved `PARTIAL` / `MISSING_INTERNAL_IDS` execution path to run `sport80_verification.reassignments` / `split_plan.verified_reassignments`, resolve `unidentifiedCompetitions` targets by explicit `assigned_lifter_id` / `target_lifter_id` before falling back to `assigned_membership` or `split_plan.splits` indices, and respect per-card `from_lifter_id` / `lifter_id` donors and `result_id` values.

- **Sport80 Homonym Verifier Database Annotation Payload & Non-Zero Exit (`scripts/production/verify-homonym-splits-sport80.js`)**:
  - Removed the non-existent `updated_at` column from the `public.admin_review_queue` update payload so live verification runs persist `evidence.sport80_verification` cleanly.
  - Added `annotationsSaved` and `annotationErrors` counters to the console summary and `__HOMONYM_VERIFY_SUMMARY_JSON__` JavaScript Object Notation (JSON) payload, exiting with code `1` whenever any database write fails (`annotationErrors > 0`).

## [Fixed] - 2026-11-29 (Eastern Standard Time)

- **Admin Review Queue `RESOLVED` Status Constraint & Error Propagation (`migrations/add_resolved_status_to_admin_review_queue.sql`, `scripts/production/execute-approved-homonym-splits.js`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration updating `admin_review_queue_status_check` to permit `'RESOLVED'` alongside `'PENDING'`, `'APPROVED'`, `'REJECTED'`, and `'DISMISSED'`.
  - Updated `scripts/production/execute-approved-homonym-splits.js` to throw when finalizing `admin_review_queue.status = 'RESOLVED'` fails (preventing false-positive `Successful` counts) and exit with code `1` whenever `Failed > 0` or a fatal error occurs.

## [Added] - 2026-11-29 (Eastern Standard Time)

- **Automated Sport80 Member-Page Verifier for Pending Homonym Splits (`scripts/production/lib/homonym-sport80-matcher.js`, `scripts/production/verify-homonym-splits-sport80.js`, `scripts/production/execute-approved-homonym-splits.js`, `tests/homonym-sport80-verifier.test.js`)**:
  - Built `scripts/production/verify-homonym-splits-sport80.js` to audit `PENDING` `homonym_split` tickets in `public.admin_review_queue` using one shared Puppeteer browser, scraping each sibling's Sport80 member page once and caching histories by `internal_id`.
  - Implemented pure-logic scorecard reconciliation in `scripts/production/lib/homonym-sport80-matcher.js` matching meet name, date window (`±14` days standard / `±30` days for Online Qualifiers), boundary-safe weight class, total, snatch, clean and jerk, and bodyweight, annotating `admin_review_queue.evidence.sport80_verification` (`VERIFIED_COMPLETE`, `VERIFIED_NO_CHANGES_NEEDED`, `PARTIAL`, `MISSING_INTERNAL_IDS`, `SCRAPE_ERROR`) and pre-filling uniquely verified `split_plan` assignments without directly mutating `usaw_meet_results`.
  - Extended `scripts/production/execute-approved-homonym-splits.js` with a fast path for `sport80_verification.batch_approvable === true` tickets to execute exact `result_id` reassignments (`from_lifter_id -> to_lifter_id`) across any sibling and cleanly resolve zero-move `VERIFIED_NO_CHANGES_NEEDED` tickets.
  - Added Jest unit test suite `tests/homonym-sport80-verifier.test.js` covering matching edge cases and all verification status classifications.

## [Added] - 2026-11-27 (Eastern Standard Time)

- **Cross-Federation Drain Runs Audit Table (`migrations/create_cross_federation_drain_runs_table.sql`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration creating `public.cross_federation_drain_runs` to persist execution history, parameters, outcome telemetry (`summary_json`), and archived console logs for Admin User Interface (UI) Step 2 queue drains (`/api/admin/pipeline/drain` -> `scripts/production/run-athlete-linking-evaluator.js`).
  - Added chronological and status indexes, Discretionary Access Control (DAC) table and identity sequence grants, and Row-Level Security (RLS) policies matching `public.iwf_pipeline_runs` and `public.cross_federation_backfill_runs` (`service_role` full access and authenticated admin access via `public.is_admin(auth.uid())`).

## [Changed] - 2026-11-23 (Eastern Standard Time)

- **Hardened Symmetrical Athlete Linking Evaluator (`v3.0-strict-physics-symmetrical`) (`scripts/production/lib/athlete-evaluator-engine.js`, `scripts/production/run-athlete-linking-evaluator.js`, `tests/athlete-evaluator-engine.test.js`)**:
  - Upgraded name normalization with non-Normalization Form Decomposition (NFD) Latin transliteration (`ł`, `ø`, `đ`, `ß`, `æ`, `œ`, `ı`), spaced `Mc` surname prefix merging, deduplicated substantive token sets (`Set`), non-identifying particle/suffix filtering (`de`, `la`, `da`, `el`, `al`, `jr`, `sr`, Roman numerals), and Levenshtein / adjacent-transposition typo detection.
  - Enforced the Strict Auto-Link Policy: auto-linking (`MATCHED`) now requires either a manual whitelist, shared-meet 6-attempt signed scorecard physics verification (`public.meet_aliases` + `MANUAL_MEET_MAP`), or an exact substantive name set with matching `gender` and `birth_year`, no uncorroborated country divergence (unless historical totals match within `<= 15` kilograms), no `> 25` kilogram historical total divergence across all meets, and a single unambiguous target.
  - Added multi-candidate tie routing to `REVIEW_NEEDED` with `evidence_breakdown.additional_candidates` so human reviewers can distinguish fractured duplicate profiles from homonyms rather than silently discarding runners-up.
  - Routed extra/missing middle names (`TOKEN_SUBSET`), 1–2 character typos (`FUZZY_EXACT_OR_SUBSET`), corroborated single-surname matches (`same country` and `<= 10` kilogram historical total delta), and bounded `±2` year or missing (`NULL`) birth-year exact-name matches to `REVIEW_NEEDED` instead of auto-linking or permanently isolating them.
  - Fixed PostgreSQL Representational State Transfer (PostgREST) 1,000-row cohort truncation by paginating target candidate and alias queries with `fetchAll()`, fixed Open Weightlifting Competition Management System (OWLCMS) whitelist/blacklist map lookups, moved whitelist resolution ahead of cohort and name pre-screening, and persisted `algorithm_version` on every evaluation update.
  - Added unit test suite `tests/athlete-evaluator-engine.test.js` validating strict false-positive guards, typo and birth-year fallback review routing, and shared-meet 6-attempt physics verification.

## [Changed] - 2026-11-20 (Eastern Standard Time)

- **Disabled Automatic Evaluation Enqueuing for International Weightlifting Federation (IWF) Imports (`scripts/production/iwf-lifter-manager.js`)**:
  - Removed `enqueueAthleteEvaluations()` and its import from `scripts/production/iwf-lifter-manager.js` so newly created International Weightlifting Federation (IWF) athletes are no longer automatically inserted as `PENDING` rows into `public.athlete_linking_evaluations`.
  - Eliminates duplicate cross-federation matching alongside `link-new-iwf-athletes.js`, while leaving USA Weightlifting (USAW) (`scripts/production/database-importer.js`), Open Weightlifting Competition Management System (OWLCMS) (`scripts/production/owlcms-importer.js`), `public.athlete_linking_evaluations`, and `scripts/production/run-athlete-linking-evaluator.js` unchanged for on-demand historical backfills from the Admin User Interface (UI).

## [Added] - 2026-11-19 (Eastern Standard Time)

- **Cross-Federation Backfill Run Audit Table (`migrations/create_cross_federation_backfill_runs_table.sql`)**:
  - Prepared an owner-run Structured Query Language (SQL) migration creating `public.cross_federation_backfill_runs` to log manual Cross-Federation Athlete Matching backfill enqueue runs triggered via the Admin User Interface (UI) Application Programming Interface (API) endpoint (`/api/admin/pipeline/seed-backfill`).
  - Configured validation checks for source/target federations (`IWF`, `USAW`, `OWLCMS`) and scope modes (`date_range`, `year`, `meet`, `full`), chronological and federation indexes, and Row-Level Security (RLS) policies matching `public.iwf_pipeline_runs` (`service_role` full access and authenticated admin access via `public.is_admin(auth.uid())`).

## [Added] - 2026-11-16 (Eastern Standard Time)

- **Static Meet Shard Generation & Refresh Pipeline (`scripts/production/assembler.js`, `scripts/production/lib/meet-shard-refresh.js`, `scripts/production/backfill-meet-shards.js`, `migrations/add_meet_shard_queue_and_triggers.sql`)**:
  - Added `generateMeet()` and `getMeetShardId()` to `scripts/production/assembler.js`, compiling Gzip-compressed UTF-8 JavaScript Object Notation (`.json.gz`) meet shards at `/meets/{federation}/{shardId}/{meetId}.json.gz` for USA Weightlifting (`usaw`), International Weightlifting Federation (`iwf`), and Open Weightlifting Competition Management System (`owlcms`) matching the frontend Application Programming Interface (API) contracts.
  - Prepared owner-run migration `migrations/add_meet_shard_queue_and_triggers.sql` creating `public.meet_shard_queue` and automated PostgreSQL triggers publishing `meet_shard_event` notifications on meet, location/listing, result, lifter, and alias mutations.
  - Extended `scripts/production/owlcms-event-daemon.js` and `scripts/production/listener.js` (Transmission Control Protocol (TCP) Port `8889`) to listen on `meet_shard_event`, drain `public.meet_shard_queue`, accept meet refresh payloads on `POST /refresh-athlete`, and expose `POST /refresh-meet`.
  - Integrated incremental meet shard refreshes into `scripts/production/run-owlcms-pipeline.js`, `scripts/production/database-importer.js`, `scripts/production/iwf-database-importer.js`, and `scripts/production/execute-approved-homonym-splits.js`.
  - Created `scripts/production/backfill-meet-shards.js` (`npm run seed:meets`) for full historical backfill and `--only-missing` / `--dry-run` / `--enqueue` reconciliation.

## [Added] - 2026-11-13 (Eastern Standard Time)

- **Batched Score Backfill (`migrations/create_gamx_batched_backfill.sql`, `scripts/maintenance/backfill_gamx_scores_batched.js`)**:
  - Prepared an owner-run, sequential backfill for all eight model-score columns across the three result tables. Preview is read-only and examines one batch per selected table; applying requires an explicit option.
  - Includes manually edited results, reports skipped results and restart points, and rolls back a batch if a trigger changes a protected field or the calculated scores. Normal calculated-field, timestamp, meet-count, and refresh-queue triggers remain active.
  - Prepared `migrations/test_gamx_batched_backfill.sql` for an owner-run rollback test; installation alone does not update results.

- **Masters Lift Score Triggers (`migrations/add_gamx_masters_lift_triggers.sql`)**:
  - Prepared an owner-run migration adding `gamx_sm` and `gamx_jm` to the three result tables, with calculation after competition-age triggers.
  - Changed, nonempty athlete gender and birth-year values propagate to linked international and Open Weightlifting Competition Management System results. Installation does not backfill existing results.
  - Prepared `migrations/test_gamx_masters_lift_triggers.sql` for an owner-run rollback test, including temporary updates to one existing athlete and result in each of two federations.

- **GAMX Masters Lift Naming (`migrations/rename_gamx_masters_lifts.sql`)**:
  - Prepared an owner-run migration to rename the masters snatch and clean-and-jerk factor tables to `gamx_sm_factors` and `gamx_jm_factors`, and their lookup types to `sm` and `jm`. It retains the factor data and does not change result scores.
  - The earlier activation migration retains its original names as historical migration steps; the post-activation verification expects the names after this rename.

- **GAMX Candidate Activation Migration (`migrations/activate_gamx_candidates.sql`)**:
  - Prepared, but did not execute, an owner-run transaction that backs up and updates youth and senior-total factors, adds distinct masters-lift factor tables, and updates the lookup function with variant-specific bodyweight handling.
  - The transaction checks the deployed lookup fingerprint and candidate keys before changes, and checks published examples before committing. It does not update result rows or triggers. `migrations/verify_gamx_activation.sql` provides a separate read-only comparison after activation.

- **GAMX Candidate Batch Loader (`scripts/utils/load_gamx_candidates.js`)**:
  - Validates the published workbooks offline by default. With explicit `--load`, inserts missing candidate factors through Supabase without modifying existing factors or result scores.
  - Checks all existing candidate rows before inserting, stops on conflicts, and verifies all candidate rows afterward using a relative tolerance of `1e-12` for numerical values. Interrupted runs can be resumed when existing rows match.

## [Added] - 2026-11-12 (Eastern Standard Time)

- **Offline GAMX Candidate Generator (`scripts/utils/generate_gamx_factor_update.py`)**:
  - Run `python scripts\utils\generate_gamx_factor_update.py --output <new-loading-file> --verification-output <new-verification-file>` to generate reviewable Structured Query Language (SQL) files without connecting to the database. The source workbooks must be in `GAMX files v2.0\GAMX v2 files pulled 20261112`; their checksums and keyed factor grids are validated before output.
  - The loading transaction creates four separate candidate tables for youth, senior total, masters snatch, and masters clean and jerk. Existing factor tables, result scores, functions, and triggers are not changed. The candidate tables have row-level security enabled with no access policies and are intended for owner review.
  - The read-only verification file checks row counts and compares eight workbook examples to scores produced by the existing database calculation function. It must be run as the candidate table owner.

## [Fixed] - 2026-11-11 (Eastern Standard Time)

- **Granular Dry-Run Investigation Telemetry (`scripts/production/iwf-database-importer.js`)**:
  - Enhanced the competition meet dry-run simulation to print comprehensive diagnostic blocks for every simulated insert, including full athlete scorecard metrics (Nation, Birth Year, Division, Category, Bodyweight, Snatch 1–3, Clean & Jerk [C&J] 1–3, Total, Rank).
  - Added class-level cohort cross-referencing against existing database records to immediately surface any potential database counterpart scorecards, aiding in the diagnosis of name variations or transliteration anomalies.
  - Added reporting for locked scorecards and structured serialization of `simulatedInsertsDetails` into `__IWF_SUMMARY_JSON__`.

- **4-Tier Chronological IWF Meet Results URL Standard (`scripts/production/iwf-config.js`, `scripts/production/iwf-database-importer.js`, `scripts/production/iwf-results-scraper.js`, `scripts/production/iwf-main.js`)**:
  - Implemented the canonical 4-tier chronological International Weightlifting Federation (IWF) meet results era standard across scrapers and ingestion scripts:
    1. Modern / Current (August 2026 – Present): `https://iwf.sport/results/results-by-events/?event_id=${eventId}`
    2. Results 2025–2026 (July 2025 – July 2026): `https://iwf.sport/results/results-by-events/results-by-events-2025-2026/?event_id=${eventId}`
    3. Mid-Range (November 2018 – May 2025): `https://iwf.sport/results/results-by-events/results-by-events-2018-2025/?event_id=${eventId}`
    4. Historical (1998 – October 2018): `https://iwf.sport/results/results-by-events/results-by-events-upto2018/?event_id=${eventId}`
  - Created robust `parseDate(dateOrYear)` and `getIwfMeetUrl(eventId, dateOrYear)` helpers in `iwf-config.js` to correctly resolve events such as Event #676 (XXIII Commonwealth Games, July 23, 2026) to the `results-by-events-2025-2026` endpoint.
  - Added Command-Line Interface (CLI) `--url` argument support with top priority across `iwf-database-importer.js` and `iwf-main.js`, bypassing recalculation and directly preserving explicit user-supplied Uniform Resource Locators (URLs).
  - Updated `iwf-results-scraper.js` navigation logic to preserve target URLs and accurately identify the `RESULTS_2025_2026` endpoint.

- **Worker Alignment: Blacklist Skipping & Career Best Total Hydration (`scripts/production/lib/athlete-evaluator-engine.js`, `scripts/production/run-athlete-linking-evaluator.js`)**:
  - Excluded permanently blacklisted evaluations (`is_blacklisted = true`) from generic `--re-evaluate` passes to prevent administrative rejections from being overwritten back to `REVIEW_NEEDED`.
  - Added candidate skipping for any candidate identifier in `task.evidence_breakdown.rejected_candidate_ids`, allowing the evaluator to evaluate the next-best candidate in the demographic cohort upon re-evaluation.
  - Implemented `fetchCareerBestTotal()` across International Weightlifting Federation (IWF), USA Weightlifting (USAW), and Open Weightlifting Competition Management System (owlcms) meet results, hydrating `best_total` on source athletes and candidate profiles passing name token gates to activate career performance delta scoring and persist totals into `evidence_breakdown`.

## [Added] - 2026-11-10 (Eastern Standard Time)

- **Ingestion Lifecycle Evaluation Hooks (`scripts/production/iwf-lifter-manager.js`, `scripts/production/database-importer.js`, `scripts/production/owlcms-importer.js`)**:
  - Integrated `enqueueAthleteEvaluations()` into the creation lifecycle for International Weightlifting Federation (IWF), USA Weightlifting (USAW), and Open Weightlifting Competition Management System (owlcms) athlete profiles.
  - Automatically enqueues newly inserted athletes for evaluation across registered peer federations in `public.athlete_linking_evaluations`, eliminating calendar lookback blindspots and establishing proactive queue-driven cross-federation graph pairing upon ingestion.

- **Symmetrical Athlete Evaluator Engine & Queue Worker (`scripts/production/lib/athlete-evaluator-engine.js`, `scripts/production/run-athlete-linking-evaluator.js`)**:
  - Implemented the core evaluator engine enforcing strict universal demographic gating `(gender, birth_year)`, multi-token name scoring, country divergence penalties, career performance delta validation, and manual mapping overrides (`MANUAL_ATHLETE_MAP`, `BLACKLIST_ATHLETE_MAP`).
  - Created the symmetrical batch queue worker that queries `PENDING` evaluations from `public.athlete_linking_evaluations`, resolves candidate pools against any registered target federation in `public.federation_registry`, inserts verified identity edges into `public.athlete_aliases` adhering to pairwise integrity (`check_alias_type = 2`), and updates the ledger with complete provenance in `evidence_breakdown` (`JSONB`).
  - Added structured summary emission (`__ATHLETE_EVALUATOR_SUMMARY_JSON__:{...}`) supporting Large Language Model (LLM) agents and administrative dashboard telemetry.

- **System Architecture Specification Document (`ARCHITECTURE.md`)**:
  - Established the definitive system architecture document detailing the multi-federation identity graph, the decoupled evaluation ledger (`public.athlete_linking_evaluations`), universal demographic anchoring, symmetrical pairing pipelines, and longitudinal federation registry standards.

- **Federation-Agnostic Athlete Linking & Evaluation Ledger Migration (`migrations/create_athlete_linking_evaluations_table.sql`)**:
  - Created the canonical migration for `public.athlete_linking_evaluations`, decoupling pairwise identity edges (`public.athlete_aliases`) from task lifecycle state.
  - Keyed evaluation states by `(source_federation_id, source_athlete_id, target_federation_id)` referencing `public.federation_registry(id)` to allow dynamic multi-federation scaling without Data Definition Language (DDL) churn.
  - Implemented rich telemetry columns including `evidence_breakdown` (`JSONB`), `confidence_score`, `algorithm_version`, and lifecycle state constraints (`PENDING`, `MATCHED`, `REVIEW_NEEDED`, `VETTED_ISOLATED`).

- **Targeted Scoping & Machine-Readable Telemetry in IWF Cross-Federation Linker (`scripts/production/link-new-iwf-athletes.js`)**:
  - Implemented granular Command Line Interface (CLI) scoping flags (`--event-id`, `--meet-id`, `--year`, `--athlete-name`, `--athlete-db-id`, `--iwf-id`, `--target-federation`, `--re-evaluate`), transitioning identity evaluation from an arbitrary lookback window to precision target cohorts.
  - Added structured JavaScript Object Notation (JSON) summary emission (`__IWF_LINKER_SUMMARY_JSON__:{...}`) upon script completion and early exits, enabling frontend Application Programming Interface (API) routes to ingest and render verified telemetry without string manipulation or regex parsing.
  - Preserved multi-federation graph enrichment by preventing athletes with existing Open Weightlifting Competition Management System (owlcms) links from being skipped during USA Weightlifting (USAW) fallback matching unless explicitly linked to USAW.
  - Resolved non-intersecting competition execution by allowing Phase 2 (USAW fallback) and Phase 3 (owlcms cohort matching) to evaluate athletes when target competitions share no direct meet-level alias with USAW.

- **IWF Pipeline Runs Audit Table Migration (`migrations/create_iwf_pipeline_runs_table.sql`)**:
  - Added the canonical database migration for `public.iwf_pipeline_runs`, persisting full scraper telemetry, console output, parameters, and run status.
  - Implemented foreign-key-decoupled `db_meet_id BIGINT NULL` tracking to allow dry-run simulations and pre-commit validations without relational constraint failures.
  - Enforced Discretionary Access Control (DAC) sequence and table permissions for `service_role` and `authenticated` roles, alongside Row-Level Security (RLS) policies requiring administrator role verification (`public.is_admin(auth.uid())`).

## [Changed] - 2026-11-10 (Eastern Standard Time)

- **Separation of Architectural Specifications and Agent Governance (`AGENTS.md`, `ARCHITECTURE.md`)**:
  - Migrated structural data architecture, ingestion pipelines, singleton mutex concurrency controls, and demographic matching rules from `AGENTS.md` into `ARCHITECTURE.md`.
  - Streamlined `AGENTS.md` to focus exclusively on agent personality, behavioral constraints, communication standards, and operational execution guardrails.

## [Fixed] - 2026-11-10 (Eastern Standard Time)

- **IWF Dry-Run Skip Telemetry Accuracy (`scripts/production/iwf-database-importer.js`)**:
  - Updated dry-run skip advisory messaging and `skipReason` telemetry to accurately reflect that non-forced skip logic only applies to scorecard re-scraping and database ingestion, clarifying that downstream cross-federation athlete pairing and alias reconciliation still execute.

- **Existing Alias Deduplication in Cross-Federation Linker (`scripts/production/link-new-iwf-athletes.js`)**:
  - Added an existing-link lookup against `public.athlete_aliases` before announcing and upserting USAW ↔ IWF roster matches in Phase 1, preventing previously verified athlete links from being erroneously reported as "new links" during repeat runs.
  - Filtered upsert payloads so only genuinely new cross-federation links trigger database writes, accurately reporting already-linked candidate counts in console output.

- **IWF Pre-Import Result Counting & Meet Name Resolution (`scripts/production/iwf-meet-manager.js`, `scripts/production/iwf-database-importer.js`)**:
  - Corrected `checkMeetHasResults()` in `scripts/production/iwf-meet-manager.js` to resolve and query by `db_meet_id` in `public.iwf_meet_results` rather than the non-existent `iwf_meet_id` column, eliminating query error `42703` and restoring accurate detection of pre-existing competition scorecards.
  - Fixed property casing in `scripts/production/iwf-database-importer.js` (`existingMeet.meet || existingMeet.Meet`), preventing meet names from rendering as `undefined` in console output and forwarding canonical `db_meet_id` directly to pre-import checks.

- **IWF Ingestion Singleton Mutex Locking & Re-Entrant Concurrency Protection (`scripts/production/iwf-lock-manager.js`, `scripts/production/iwf-database-importer.js`)**:
  - Integrated `LockManager` singleton locking into `importEventToDatabase()` and `batchImportEvents()` in `scripts/production/iwf-database-importer.js`, guaranteeing that parallel or re-triggered importer processes cannot execute simultaneously against the same or concurrent competitions.
  - Upgraded `scripts/production/iwf-lock-manager.js` to enforce depth-counted re-entrant locking (`lockDepth`) within the same Process Identifier (PID), enabling orchestrators (`iwf-main.js`) to invoke `importEventToDatabase()` without deadlock.
  - Implemented live process verification via `process.kill(pid, 0)` with dead-PID recovery, automatically reclaiming stale locks upon abnormal process termination.
  - Added process exit hooks (`exit`, `SIGINT`, `SIGTERM`) to guarantee that file locks are released cleanly upon exit.

- **IWF Meet 700 Duplicate Scorecard Cleanup (`public.iwf_meet_results`)**:
  - Identified and removed 258 duplicate scorecards in `public.iwf_meet_results` for Meet 2989 (2026 IWF World Championships) caused by concurrent execution races prior to mutex enforcement, restoring authentic state to 445 distinct athlete scorecards with zero duplicate profiles in `public.iwf_lifters`.

- **IWF Lifter Duplicate Key Recovery & Safe Identity Resolution (`scripts/production/iwf-lifter-manager.js`, `scripts/production/iwf-results-importer.js`)**:
  - Replaced strict `.single()` with safe `.limit(1)` during International Weightlifting Federation (IWF) lifter identifier lookups in `findOrCreateLifter()`, preventing query failures and unhandled errors when resolving existing athletes.
  - Added an automated recovery handler for PostgreSQL unique constraint violations (`uq_iwf_lifters_iwf_lifter_id`, error code `23505`), fetching and returning the existing lifter record upon insert collision rather than returning `null`.
  - Added explicit diagnostic validation in `importAthleteResult()` to prevent unhandled null dereferences when scorecard records are mapped.

- **Meet Alias Upsert Promise Handling in Cross-Federation Linker (`scripts/production/link-new-iwf-athletes.js`)**:
  - Replaced unsupported `.catch()` on Supabase `PostgrestFilterBuilder` with standard `try / catch` handling during `meet_aliases` upsert operations in `scripts/production/link-new-iwf-athletes.js`, preventing fatal `TypeError` interruptions during competition mapping.

- **Canonical Modern Results Endpoint & Explicit `--url` Input Authority (`scripts/production/iwf-config.js`, `scripts/production/iwf-database-importer.js`, `scripts/production/iwf-results-scraper.js`, `output/iwf_events_2026.json`)**:
  - Restored canonical root `https://iwf.sport/results/results-by-events/` as `URLS.MODERN.BASE` and `URLS.MODERN.EVENT_DETAIL` in `scripts/production/iwf-config.js`, preventing event ID lookups from arbitrarily prefixing the `results-by-events-2025-2026/` sub-path onto modern competitions.
  - Enforced user-supplied `--url` priority in `scripts/production/iwf-database-importer.js`, guaranteeing that an administrator's explicit target URL is never discarded or overridden by stale on-disk discovery cache records (`output/iwf_events_YYYY.json`).
  - Added `--url` support to the command-line interface and `main()` invocation in `scripts/production/iwf-results-scraper.js`, automatically extracting the event identifier when `--event-id` is omitted and forwarding the exact target URL directly to Puppeteer navigation.
  - Corrected cached metadata for Event 700 (2026 IWF World Championships) in `output/iwf_events_2026.json`.

## [Fixed] - 2026-11-09 (Eastern Standard Time)

- **Preservation of Creation Timestamps on Meet, Location & Result Updates (`scripts/production/iwf-meet-manager.js`, `scripts/production/iwf-results-importer.js`)**:
  - Fixed `upsertIWFMeet()` and `upsertIWFMeetLocation()` in `scripts/production/iwf-meet-manager.js` to omit `created_at` from the upsert payload when updating an existing competition or venue location, preventing PostgreSQL `ON CONFLICT (iwf_meet_id) DO UPDATE SET` clauses from overwriting historical creation timestamps with the current execution time.
  - Omitted `created_at` from `updatePayload` in `insertResultRecord()` (`scripts/production/iwf-results-importer.js`), ensuring that re-scrapes or targeted single-athlete updates in `public.iwf_meet_results` preserve their original insertion timestamps while updating `updated_at`.
  - Preserved existing database values on updates so partial re-scrapes do not replace existing non-null venue coordinates or names with null.

- **Dynamic Competition Metadata Discovery & Single-Event On-Demand Ingestion (`scripts/production/iwf-results-scraper.js`, `scripts/production/iwf-database-importer.js`)**:
  - Implemented `discoverEventCardMetadata()` in `scripts/production/iwf-results-scraper.js` to query the annual competition listing page and extract authentic competition titles, dates, and venue locations (`city`, `country`) from event cards whenever on-disk annual discovery caches (`output/iwf_events_YYYY.json`) are absent, automatically persisting newly discovered events to disk.
  - Extracted competition headings directly from the page Document Object Model (DOM) (`.title__filters h2`, `.title__event h2`) during results scraping.
  - Eliminated synthetic placeholder date injection (`YYYY-01-01`) in `scripts/production/iwf-database-importer.js`, synchronizing authentic competition metadata and dates discovered during scraping into `meetMetadata` before invoking meet and location upserts.

- **IWF Modern Era Endpoint Resolution & Direct `--url` Pipeline Navigation (`scripts/production/iwf-config.js`, `scripts/production/iwf-database-importer.js`, `scripts/production/iwf-results-scraper.js`, `weightlifting-frontend/app/api/admin/iwf-upload/route.ts`)**:
  - Corrected `URLS.MODERN` in `scripts/production/iwf-config.js` to target the official `results-by-events-2025-2026/` sub-path instead of the generic search landing page (`results-by-events/`), preventing Puppeteer scrapers from landing on search forms where competition result tabs are absent.
  - Added direct `--url <url>` parameter support across `scripts/production/iwf-database-importer.js` and `scripts/production/iwf-results-scraper.js`, ensuring that when an administrator inputs a full event URL, the scraper navigates directly to that exact URL rather than reconstructing or altering endpoint paths.
  - Updated frontend admin upload API route (`weightlifting-frontend/app/api/admin/iwf-upload/route.ts`) to forward `--url` when a full HTTP URL is entered into the dashboard.

## [Added] - 2026-11-09 (Eastern Standard Time)

- **Persistent Cross-Federation Meet Aliases & Verbose Linker Telemetry (`scripts/production/link-new-iwf-athletes.js`)**:
  - Integrated `scripts/production/link-new-iwf-athletes.js` with `public.meet_aliases` to resolve and persist cross-federation competition pairings across International Weightlifting Federation (IWF) and USA Weightlifting (USAW), querying persistent meet relationships prior to evaluating heuristics or manual code maps.
  - Automatically writes newly discovered and verified meet pairings to `public.meet_aliases` to ensure competition cross-references persist for bidirectional frontend navigation.
  - Upgraded linker console logging to explicitly output every recently updated IWF competition (ID, title, date), every established meet pairing with provenance tag, and the names, federation identifiers, and confidence scores for each athlete alias inserted into `public.athlete_aliases`.

- **Automated Post-Import Duplicate Audit & Idempotent Queue Staging (`scripts/production/iwf-database-importer.js`)**:
  - Implemented `auditMeetDuplicates(dbMeetId, meetName, iwfMeetId)` in `scripts/production/iwf-database-importer.js`, executing an automated database audit immediately following meet results ingestion in `importEventToDatabase()`.
  - Audits `public.iwf_meet_results` for the ingested competition to detect any athlete recorded under multiple distinct bodyweight classes (`count(DISTINCT weight_class) > 1`), automatically staging new anomaly review items into `public.admin_review_queue` with category `iwf_duplicate`.
  - Integrates with database-enforced idempotency (`uq_admin_review_iwf_duplicate_pending`) to safely handle repeat imports without creating duplicate tickets, permanently eliminating reliance on static catalog seeder files (`DUPLICATE_DATA_CORRECTION.json`).
  - Exported `auditMeetDuplicates` in `module.exports` for programmatic and maintenance execution.

## [Changed] - 2026-11-08 (Eastern Standard Time)

- **Strict Canonical IWF Shard Identification & Surrogate Key Isolation (`scripts/production/assembler.js`)**:
  - Enforced strict primary-source indexing in `id_collector` by requiring `iwf_lifter_id NOT NULL` and eliminating the `COALESCE(iwf_lifter_id, db_lifter_id)` fallback for International Weightlifting Federation (IWF) static shards, guaranteeing internal database serial surrogate keys (`public.iwf_lifters.db_lifter_id`) never pollute the public `/iwf/` shard storage directory or cause future identifier namespace collisions.
  - Canonicalized the root `data.id` property in `generateAthlete()` to resolve strictly to `row.prime_iwf_official_id` when assembling IWF profiles, and explicitly exposed `iwf_lifter_id` and `db_lifter_id` at the root of the assembled athlete payload.
  - Joined `public.iwf_lifters` in `iwf_results_agg` to inject both `iwf_lifter_id` and `db_lifter_id` onto each competition result scorecard item in `data.iwf_results`, ensuring downstream frontend components (meet tables, personal best adapters, and charts) link exclusively to canonical federation numbers.

## [Added] - 2026-11-08 (Eastern Standard Time)

- **High-Fidelity Dry-Run Simulation, Skip Enforcement & Split Action Telemetry (`scripts/production/iwf-database-importer.js`)**:
  - Enforced real-world non-forced skip behavior in `--dry-run` mode when `!options.force`: if the competition already has results in `public.iwf_meet_results`, the importer emits a skip advisory log and returns `wouldSkip: true`, `skipReason`, and 0 simulated mutations without executing unnecessary web scraping.
  - Implemented scorecard simulation evaluation in `--dry-run` mode comparing scraped weight classes and athlete names against existing `public.iwf_meet_results` rows: scorecards are categorized as `UPDATE` (with field-level diff detection across attempts and totals), `INSERT` (for missing scorecards, preserving multi-category additions like Robert Hawkins in 85 kg), or `LOCKED_SKIP` (for scorecards protected by `manual_override = true`).
  - Added `simulatedUpdates`, `simulatedInserts`, `simulatedLocked`, `simulatedAction`, `existingResultId`, and `diffFields` to `summary.importStats` and `###TARGET_ATHLETE_JSON###`.

- **Multi-Category Athlete Parser Keying, Targeted Dry-Run Scorecard Validation & Canonical `iwf_meet_id` Summary Output (`scripts/production/iwf-results-scraper.js`, `scripts/production/iwf-database-importer.js`)**:
  - Scoped athlete keys by weight class (`${name}-${nation}-${birthYear}-${weight_class}`) and broadened weight class header detection (`<h2>` and `<h3>`) in `parseAttemptHTML()` (`scripts/production/iwf-results-scraper.js`) to preserve multi-category athletes competing across distinct bodyweight classes in the same meet (such as Robert Hawkins in 77 kg and 85 kg at the 2000 Junior World Championships, Event #154).
  - Enhanced `--dry-run` mode in `scripts/production/iwf-database-importer.js` to execute in-memory `--athlete-name` filtering, printing a full scorecard breakdown (Snatch 1–3, Clean & Jerk 1–3, Total, Rank, Weight Class, Bodyweight, Nation, and Year of Birth) when matched (`athleteFound: true`) or listing close candidate matches when absent (`athleteFound: false`), and bypassing the pre-scrape skip check on existing meets during dry runs.
  - Added formatted `###TARGET_ATHLETE_JSON###` tagged block to standard output (`stdout`) and aligned `summary.importStats` properties (`athleteName`, `athleteFound`, `targetAthlete`, `targetAthletes`, `matchedScorecards`, `iwf_meet_id`) for frontend preview ingestion.
  - Standardized all summary return objects and structured `__IWF_SUMMARY_JSON__` standard output (`stdout`) payloads in `scripts/production/iwf-database-importer.js` to explicitly expose canonical `iwf_meet_id` at the root and in `importStats`.
  - Implemented `parseIwfEventHtml()` in `scripts/production/iwf-results-scraper.js` and `--html-file` / `--meet-name` Command Line Interface (CLI) options in `scripts/production/iwf-database-importer.js`.

## [Fixed] - 2026-11-07 (Eastern Time)

- **Outbox Queue Deletion Microsecond Precision Fix (`scripts/production/listener.js`, `scripts/production/owlcms-event-daemon.js`)**:
  - Keyed queue deletions strictly on composite primary key `(federation, entity_id)` in `public.athlete_shard_queue`.
  - Eliminated microsecond-to-millisecond truncation mismatch where JavaScript `Date` serialization caused `enqueued_at <= $3` inequality filters to evaluate to `false`, which previously prevented processed athletes from being deleted and trapped both background shard daemons in an unthrottled 100% CPU loop.

- **Headless Stealth Browser Configuration, Total Lift Parsing & Virtual Display Execution (`scripts/production/iwf-config.js`, `scripts/production/iwf-results-scraper.js`, `.github/workflows/iwf-daily-results-pipeline.yml`)**:
  - Configured Puppeteer launch arguments in `iwf-config.js` with `--disable-blink-features=AutomationControlled`, `--disable-features=IsolateOrigins,site-per-process`, and 1080p desktop viewport dimensions.
  - Injected `evaluateOnNewDocument()` overrides in `iwf-results-scraper.js` to suppress `navigator.webdriver` and mock standard `window.chrome`, `navigator.plugins`, and `navigator.languages` to evade automated bot detection heuristics.
  - Added X Virtual Framebuffer (Xvfb) execution (`xvfb-run --auto-servernum`) to `.github/workflows/iwf-daily-results-pipeline.yml` so Chromium runs as a full Graphical User Interface (GUI) desktop browser on Ubuntu runners.
  - Implemented an automated post-verification redirect drain in `iwf-results-scraper.js` that detects Cloudflare's `"Verification successful"` signal and waits for the final page redirect to complete before evaluating results tabs.
  - Added `permissions: { contents: read, issues: write }` to `.github/workflows/iwf-daily-results-pipeline.yml` to authorize failure issue creation.
  - Fixed `parseAttemptHTML()` in `iwf-results-scraper.js` to recognize the `'total'` lift section, extracting official competition ranks and totals while preventing Total cards from overwriting Clean & Jerk attempt fields.

- **Scraper Tab Diagnostics & Output Artifact Upload (`scripts/production/iwf-results-scraper.js`, `.github/workflows/iwf-daily-results-pipeline.yml`)**:
  - Enhanced `clickMensTab()` in `iwf-results-scraper.js` to log all discovered clickable DOM candidate elements, page title, and body text snippets upon selector failure, and saved full HTML page snapshots to `output/event_${eventId}_page.html`.
  - Added `output/` to the failure artifact upload in `.github/workflows/iwf-daily-results-pipeline.yml` to preserve diagnostic screenshots and HTML snapshots across runs.

- **Administrative Repair Protection, Scraper Failure Propagation & Clean Navigation (`scripts/production/iwf-database-importer.js`, `scripts/production/iwf-results-scraper.js`, `scripts/production/iwf-results-importer.js`, `scripts/production/assembler.js`, `scripts/production/populate-admin-review-queue.js`)**:
  - Propagated execution exit codes in `iwf-database-importer.js` so failed scrapes and event imports throw errors and exit with code `1`, preventing GitHub Actions runs from masking failures as successful completions.
  - Replaced custom HTTP cache-busting headers (`page.setExtraHTTPHeaders`) with Puppeteer native `page.setCacheEnabled(false)` in `iwf-results-scraper.js` to eliminate Cross-Origin Resource Sharing (CORS) header rejections on third-party security verification scripts while logging page titles upon navigation.
  - Implemented `manual_override = true` lock protection in `iwf-results-importer.js` (`insertResultRecord()`) to ensure administrator-repaired scorecards are never overwritten during `--force` re-scrapes, and added pre-insert duplicate checks to protect split scorecards from being re-created under donor athletes.
  - Added fallback static shard keying in `assembler.js` using `COALESCE(iwf_lifter_id, db_lifter_id)` so newly provisioned international athletes lacking official registry identifiers receive valid static shards.
  - Added queue deduplication in `populate-admin-review-queue.js` (`ingestIwfDuplicates()`) querying `public.admin_review_queue` across all statuses (`PENDING`, `APPROVED`, `RESOLVED`, `REJECTED`) to avoid re-staging resolved items.

- **Multi-Category Same-Meet Result Preservation & Targeted Workflow Dispatch (`scripts/production/iwf-results-importer.js`, `scripts/production/iwf-database-importer.js`, `scripts/production/iwf-results-scraper.js`, `.github/workflows/iwf-daily-results-pipeline.yml`)**:
  - Fixed conflict detection in `insertResultRecord()` by including `weight_class` in composite key matching, ensuring athletes officially competing across multiple weight classes in the same meet (e.g., Robert Hawkins in 77 kg and 85 kg at the 2000 Junior World Championships, Event #154) are preserved as distinct scorecards rather than overwriting existing records.
  - Added `--athlete-name` filtering and preserved existing meet metadata fallbacks in `iwf-database-importer.js` and `iwf-results-importer.js`.
  - Added fallback resolution for local Google Chrome binaries in `iwf-results-scraper.js`.
  - Enhanced GitHub Actions workflow `iwf-daily-results-pipeline.yml` with `workflow_dispatch` inputs for `event_id`, `force`, and `athlete_name` to allow targeted competition and athlete re-scraping directly from GitHub Actions.

## [Added] - 2026-11-06 (Eastern Time)

- **Unified Shard Daemon & PostgreSQL Outbox Listener (`scripts/production/listener.js`)**:
  - Embedded real-time PostgreSQL `LISTEN athlete_shard_event` notification listener and atomic `public.athlete_shard_queue` outbox drainer directly into `listener.js`.
  - Enabled instantaneous, automatic static shard compilation on disk upon any database `INSERT`, `UPDATE`, or `DELETE` across athletes, scorecards, rankings, and aliases with 1500ms debouncing, while preserving the Transmission Control Protocol (TCP) Port 8889 Hypertext Transfer Protocol (HTTP) webhook endpoint.

- **Tri-Category Member Collision Partitioning & Shard Data Hygiene Guards (`scripts/production/assembler.js`, `scripts/production/scan-usaw-name-changes.js`, `scripts/production/populate-admin-review-queue.js`)**:
  - Implemented three-way partitioning of member collisions in `scan-usaw-name-changes.js` and `populate-admin-review-queue.js`:
    1. `duplicate_profile`: Accounts sharing identical member numbers and names (e.g. Member #1076819) with `display_former_name: false`.
    2. `data_hygiene_typo`: Email placeholders (e.g. Member #1088642), numeric strings, or minor clerical surname typos (e.g. Member #1084623, `Darius Castllo` vs `Castillo`) with `display_former_name: false`.
    3. `name_change_merge`: Authentic surname amendments and aliases (e.g. Member #1030146, `Angelica Romero` → `Truett`) defaulting to `display_former_name: true`.
  - Added shared hygiene and clerical typo detection (`isMinorClericalTypo`, `isDataDefectString`, `levenshteinDistance`, `isAdjacentTransposition`) across the pipeline.
  - Guarded `historical_names` aggregation in `assembler.js` to skip defect strings and minor typos on historical scorecards so public profiles do not advertise scraper/data entry errors as former names.

- **Historical Name Transition Timeline & Static Shard Delivery (`scripts/production/assembler.js`, `scripts/production/scan-usaw-name-changes.js`, `scripts/production/populate-admin-review-queue.js`)**:
  - Enhanced static shard compiler (`assembler.js`) to include `r.lifter_name` in `usaw_results_agg` and dynamically compute `historical_names: [{ name, start_year, end_year, first_seen, last_seen, meet_count }]` in root static athlete shards for all competitions where the scorecard name diverged from the canonical athlete name.
  - Enabled zero-database-overhead frontend rendering of historical name notices (e.g. *"Formerly competed as Angelica Romero (2017–2021)"*) directly from static gzip shards.
  - Enriched name-change review queue staging in `scan-usaw-name-changes.js` and `populate-admin-review-queue.js` by querying `public.usaw_meet_results` for earliest and latest competition dates across candidate lifters and storing `evidence.timeline: { former_name, former_start_year, former_end_year, canonical_name, canonical_start_year, former_meet_count, canonical_meet_count }` for administrative comparison cards.

## [Fixed] - 2026-11-06 (Eastern Time)

- **Comprehensive Sibling Profile Candidate Pool Resolution in Homonym Split Staging (`scripts/production/populate-admin-review-queue.js`)**:
  - Implemented `resolveHomonymCandidates(athleteName)` to query `public.usaw_lifters` by `athlete_name ILIKE ...` with self-draining `.range()` pagination across the entire table, eliminating candidate undercounting and result truncation.
  - Added `reconcileSplitPlanWithSiblings()` to synchronize discovered sibling profiles into `evidence.split_plan.splits`, attaching their existing Primary Key (PK) `lifter_id` values and ensuring previously omitted sibling records (e.g. `lifter_id: 4082`, Member #197954) are fully represented as candidate splits.
  - Reconciled `unidentifiedCompetitions` against candidate `lifter_id`s, automatically reassigning confirmed scorecards (e.g. Meets #224 and #435) to their corresponding candidate splits and purging them from the unidentified pool.
  - Added targeted review item repair capabilities via Command Line Interface (CLI) flags (`--queue-id` and `--athlete-name`).

## [Fixed] - 2026-11-05 (Eastern Time)

- **PostgreSQL Port `5432` External Firewall Hardening on Hetzner Host (`46.62.223.85`)**:
  - Remediated public internet exposure of `supabase-db-zoss8scsow00wsssgkck0g88` (`0.0.0.0:5432` and `[::]:5432`) reported by the German Federal Office for Information Security (*Bundesamt für Sicherheit in der Informationstechnik*, BSI) / Computer Emergency Response Team for Federal Agencies (CERT-Bund) scan from `2026-11-03 09:05:09 AM Eastern Standard Time (EST)`.
  - Inserted persistent `DROP` rules in `DOCKER-USER` and `INPUT` chains across `iptables` (Internet Protocol version 4 (IPv4)) and `ip6tables` (Internet Protocol version 6 (IPv6)) via `netfilter-persistent` (`/etc/iptables/rules.v4` and `/etc/iptables/rules.v6`) restricted strictly to inbound packets on the external Wide Area Network (WAN) interface (`-i eth0 -p tcp --dport 5432 -j DROP`).
  - Preserved uninterrupted internal Docker bridge connectivity (`10.0.1.9 -> 46.62.223.85:5432`) for the containerized Open Weightlifting Competition Management System (OWLCMS) event and static shard daemon (`scripts/production/owlcms-event-daemon.js`).

- **Graceful Handling of Multi-Entity Clusters & Unresolved Collapsed Lifter Identifiers in Homonym Split Engine (`scripts/production/execute-approved-homonym-splits.js`)**:
  - Added resolution for donor/anchor lifters (`evidence.anchor_lifter_id`) when `primary_entity_id <= 0` or when scorecards were historically accumulated under a pre-existing member record (e.g. Person 1 in a scorecard partition).
  - Supported flexible competition schemas accepting both array of numeric meet identifiers (`meets: [413, ...]`, `competitions: [413, ...]`) and detailed objects (`[{ meet_id: 413 }, ...]`).
  - Added short-circuiting for scorecards already attached to the anchor lifter to avoid redundant Database (DB) writes, and enqueued both target and donor lifters to `public.athlete_shard_queue` for static JavaScript Object Notation (JSON) shard rebuilds.

- **Eliminate Cross-Federation False Positives in Static Shard Reconciler (`scripts/production/reconcile-stale-shards.js`)**:
  - Updated `inspectShard()` in deep verification mode (`--deep`) to evaluate result counts strictly against the active scan's federation array (`shardData.usaw_results` for United States of America Weightlifting (USAW), `shardData.iwf_results` for International Weightlifting Federation (IWF), and `shardData.owlcms_results` for Open Weightlifting Competition Management System (OWLCMS)).
  - Prevents athletes with cross-federation alias links from being erroneously flagged with `COUNT_MISMATCH` staleness due to total shard results exceeding single-federation Database (DB) scorecard counts.

## [Added] - 2026-11-05 (Eastern Time)

- **Approved Homonym Split Execution Engine (`scripts/production/execute-approved-homonym-splits.js`)**:
  - Implemented transactional processor for approved review items in `public.admin_review_queue` (`category = 'homonym_split'`, `status = 'APPROVED'`).
  - Provisions distinct Primary Key (PK) records in `public.usaw_lifters` for Persons 1..N based on approved split plans, retaining the collapsed `lifter_id` for Person 1 to preserve historical foreign key stability.
  - Reassigns confirmed scorecards (`splits[i].competitions`) and triaged scorecards (`unidentifiedCompetitions` mapped via `assigned_membership` or `assigned_to`) in `public.usaw_meet_results` to each target athlete.
  - Automatically enqueues all separated `lifter_id`s into `public.athlete_shard_queue` to trigger immediate static JavaScript Object Notation (JSON) shard regeneration.
  - Finalizes queue items to `status = 'RESOLVED'` with an execution summary payload recording reassignments and target identities.

## [Added] - 2026-11-04 (Eastern Time)

- **Universal Multi-Federation Athlete Static Shard Outbox & Event Daemon (`migrations/add_athlete_shard_queue_and_triggers.sql`, `scripts/production/owlcms-event-daemon.js`, `scripts/production/reconcile-stale-shards.js`)**:
  - Implemented transactional PostgreSQL outbox table `public.athlete_shard_queue` with primary key `(federation, entity_id)` to decouple athlete data ingestion from static JavaScript Object Notation (JSON) shard generation.
  - Attached automated row-level and statement-level triggers across all 8 federation tables (`usaw_meet_results`, `usaw_lifters`, `usaw_division_rankings`, `iwf_meet_results`, `iwf_lifters`, `owlcms_meet_results`, `owlcms_lifters`, and `athlete_aliases`), capturing `OLD` and `NEW` entities across inserts, updates, and deletes and publishing `athlete_shard_event` notifications.
  - Upgraded production daemon `scripts/production/owlcms-event-daemon.js` to listen simultaneously on `owlcms_pipeline_event` and `athlete_shard_event`, batch-draining the outbox queue using a persistent PostgreSQL connection pool and generating static compressed shards (`.json.gz`) via `assembler.js`.
  - Created historical reconciliation and catch-up utility `scripts/production/reconcile-stale-shards.js` supporting `--dry-run`, `--compile`, `--deep` (verifying gzip result counts against database aggregates), `--force` (recompiling or enqueuing athletes regardless of timestamp freshness), and verbose single-athlete identity tracking (`--athlete-id=<id>`).

## [Fixed] - 2026-11-04 (Eastern Time)

- **Disambiguate United States of America Weightlifting (USAW) Internal Lifter Identifiers (`lifter_id`) from Membership Numbers (`scripts/production/assembler.js`, `scripts/production/owlcms-event-daemon.js`, `scripts/production/reconcile-stale-shards.js`)**:
  - Resolved numerical Primary Key (PK) collisions where an internal `usaw_lifters.lifter_id` collided with an identical six-digit `membership_number` belonging to a different athlete during background shard compilation.
  - Added dedicated parameter `usaw_lifter_id` to `generateAthlete()` in `scripts/production/assembler.js`, allowing direct internal database identity resolution without ambiguous `membership_number::text = $1 OR lifter_id::text = $1` database queries.
  - Updated outbox queue draining in `scripts/production/owlcms-event-daemon.js` to dispatch `usaw_lifter_id: entity_id` when processing USAW mutations from `public.athlete_shard_queue`.
  - Upgraded `scripts/production/reconcile-stale-shards.js` to check `/var/www/athlete-data/usaw/{shard}/{membership_number}.json.gz` for athletes with valid membership numbers and `/var/www/athlete-data/internal/{shard}/{lifter_id}.json.gz` for unlinked or guest athletes who lack membership numbers, preventing false staleness reports and compiling both public and internal shards accurately.

- **Stale Static Shard Prevention for Unlinked USAW Athletes**:
  - Resolved the systemic issue where United States of America Weightlifting (USAW) athlete mutations (e.g. Denis Couture, USAW Membership Number: `1047936`, internal `lifter_id: 199867`) ingested via GitHub Actions failed to recompile static shards on the Hetzner host because background daemons previously only rebuilt shards for Open Weightlifting Competition Management System (OWLCMS) meets or newly created cross-federation alias links.
  - Dropped defective and inactive webhook trigger `refresh_athlete_json_trigger()` that relied on unconfigured local webhooks.

## [Added] - 2026-11-01 (Eastern Time)

- **Self-Hosted Umami Analytics Deployment & Infrastructure Hardening**:
  - Provisioned self-hosted Umami Analytics (`ghcr.io/umami-software/umami:3.0.3`) paired with an isolated PostgreSQL 16 database container in Coolify on Hetzner host `46.62.223.85`.
  - Configured Traefik reverse proxy routing with automatic Let's Encrypt Transport Layer Security (TLS) certificate generation for `https://analytics.owlanalytics.org`.
  - Remediated root disk saturation (`/dev/sda1` 100% full) by vacuuming system logs and enforcing the 7-day remote backup retention policy across historical database dumps in `/data/coolify/backups/databases/root-team-0`, reclaiming over 20 Gigabytes (GB) of storage.

## [Added] - 2026-10-19 (Eastern Time)

- **Automated Open Weightlifting Competition Management System (OWLCMS) Venue Geocoding & Coordinate Pipeline (`scripts/production/owlcms-geocoder.js`, `scripts/production/sweep-owlcms-geocodes.js`, `scripts/production/run-owlcms-pipeline.js`, `scripts/production/owlcms-upload-server.js`)**:
  - Upgraded `scripts/production/owlcms-geocoder.js` with a multi-engine cascading geocoding pipeline featuring **Photon** (`https://photon.komoot.io`) as the primary Point of Interest (POI) geocoder with **OpenStreetMap (OSM) Nominatim** as an intelligent fallback.
  - Implemented cascading query address resolution: Query 1 Composite (`"{venue}, {city}"`), Query 2 Primary Address (splitting comma-delimited venue strings to extract street address indicators + city), and Query 3 Fallback (`"{city}, {country_name}"`).
  - Added comprehensive International Olympic Committee (IOC), International Organization for Standardization (ISO) 3166-1 alpha-2, and English country name resolution tables covering all 192 International Weightlifting Federation (IWF) member nations, verifying candidate POI country codes against host country metadata.
  - Enhanced sweep worker `scripts/production/sweep-owlcms-geocodes.js` to accept `--meet_id <id>` arguments for targeted immediate geocoding as well as global batch sweeps for un-geocoded competitions.
  - Integrated venue geocoding directly into the singleton pipeline runner `scripts/production/run-owlcms-pipeline.js` as Step 1, ensuring map coordinates (`latitude`, `longitude`) are populated immediately for frontend map rendering (`MeetHubSpokeMap`) before longer-running athlete linking passes execute.
  - Updated upload server endpoint `POST /api/pipeline/run` in `scripts/production/owlcms-upload-server.js` to forward `{ event, meet_id }` payloads to the pipeline runner.
  - Backfilled Meet #5 (*Australian Weightlifting Federation [AWF] Masters and Australian Masters Games* in Gungahlin, Australian Capital Territory [ACT], Australia) with authoritative coordinates (`latitude = -35.187663`, `longitude = 149.1372014`) and synchronized country codes for 110 competition results.

## [Added] - 2026-10-13 (Eastern Time)

- **Incorporate Open Weightlifting Competition Management System (OWLCMS) Results & Lifter Aliases into Athlete Static Shards (`scripts/production/assembler.js`, `scripts/production/listener.js`, `scripts/production/link-new-owlcms-athletes.js`, `scripts/production/seed.js`)**:
  - Enriched `owlcms_results_agg` query in `scripts/production/assembler.js` to output `result_id`, `weight_class`, and `country_code` alongside existing fields, ensuring full compatibility with United States of America Weightlifting (USAW) and International Weightlifting Federation (IWF) shard consumers.
  - Hardened primary OWLCMS Identification (ID) selection with deterministic `ORDER BY id ASC LIMIT 1`, and integrated `mapCountryCodeToName` for accurate country name resolution across international OWLCMS entries.
  - Injected shard-specific `id` into static Gzip-compressed JavaScript Object Notation (`.json.gz`) outputs across all Quad-Writer branches (`/usaw/`, `/iwf/`, `/internal/`, `/owlcms/`).
  - Updated real-time webhook listener `scripts/production/listener.js` on Port 8889 to accept `owlcms_id` in `POST /refresh-athlete` payloads and trigger multi-federation shard regeneration.
  - Enhanced post-ingestion shard triggering in `scripts/production/link-new-owlcms-athletes.js` to compile static shards on Port 8888 for 100% of processed athletes in newly ingested meets (both linked and unlinked OWLCMS lifters).
  - Added Pass 3 to bulk seeder `scripts/production/seed.js` to query and compile static shards for historical standalone OWLCMS lifters who lack USAW or IWF links.

## [Added] - 2026-10-04 (Eastern Time)

- **Open Weightlifting Competition Management System (owlcms) Meet Geocoding & Participant Country Validation (`migrations/add_owlcms_coordinates_and_country_code.sql`, `scripts/production/owlcms-geocoder.js`, `scripts/production/owlcms-importer.js`, `scripts/production/sweep-owlcms-geocodes.js`, `scripts/production/backfill-owlcms-coordinates-and-countries.js`)**:
  - Applied schema migration adding `latitude double precision` and `longitude double precision` to `public.owlcms_meets`, and `country_code text` to `public.owlcms_meet_results` with index `idx_owlcms_meet_results_country_code`.
  - Built automated geocoding service `scripts/production/owlcms-geocoder.js` using OpenStreetMap (OSM) Nominatim Application Programming Interface (API) with 1.1-second rate-limiting delay and intelligent candidate query cascade (including inverted `competitionCity`/`competitionSite` pairs).
  - Integrated automatic geocoding into `scripts/production/owlcms-importer.js` on meet upload and enriched athlete parsing to resolve canonical 3-letter International Olympic Committee (IOC) / International Organization for Standardization (ISO-3) country codes from `ath.federationCodes`, `ath.country`, delegation teams, and 3-letter clubs into `public.owlcms_lifters` and `public.owlcms_meet_results`.
  - Created resilience sweep worker `scripts/production/sweep-owlcms-geocodes.js` and hooked into singleton pipeline runner `scripts/production/run-owlcms-pipeline.js` to automatically heal any un-geocoded meets or missing result country codes.
  - Backfilled historical meets: Meet Identifier (ID) 4 (*CAMPEONATOS PANAMERICANOS SUB 15, SUB 17 Y CAMPEONATOS SUDAMERICANOS...* in Guayaquil, Ecuador) updated to `latitude: -2.1894`, `longitude: -79.8891`, and Meets 1–3 backfilled with Canadian venue coordinates.
  - Backfilled canonical IOC country codes for 100% of participants in Meet ID 4 (181 platform appearances across `ECU`, `VEN`, `PER`, `CHI`, `BOL`, `BRA`, `USA`, `ARG`, `CAN`, `ARU`, `COL`, `URU`, `PAN`, `CRC`, `HON`) and Canadian domestic meets (`CAN`).

## [Fixed] - 2026-09-28 (Eastern Time)

- **USA Weightlifting (USAW) Specialty Clubs Verbatim-Only Correction (`migrations/fix-usaw-specialty-verbatim-2026-09-28.sql` — generated, NOT yet applied; run manually per project protocol, then `migrations/verify-usaw-specialty-verbatim-2026-09-28.sql`)**:
  - Adopted as-written/as-found rule: `public.usaw_clubs.community_designation` is the sole source of truth, stored byte-verbatim from the Black, Indigenous, and People of Color (BIPOC) / Lesbian, Gay, Bisexual, Transgender, Queer, Intersex, and Asexual+ (LGBTQIA+) page. `is_bipoc_owned` / `is_lgbtqia_owned` are deprecated, frozen, never re-derived (any token-to-flag mapping is editorializing and prohibited).
  - Proven defects fixed (static-page assumption, no source-change excuse): `Brightside Barbell` backfilled to verbatim `LGBTQIA+` (flags frozen false); `Blaze Barbell` (Naples, Florida, Jason Anderson) inserted as new stub with verbatim `LGBTQIA+`, geocode / Weightlifting State Organization (WSO) left null for the overnight daily pipeline — never merged with `Ablaze Barbell`; `Ablaze Barbell` specialty fields cleared as proven substring-collision misattribution (`"ablaze barbell".includes("blaze barbell")`), base directory row preserved. Remaining 14 extras untouched pending forensic `SELECT` review.
  - Hardened `scripts/production/sync-usaw-specialty-clubs.js`: removed raw substring fallback, added header-text column resolution (abort on unrecognized shape instead of fixed-index misparse), exact-normalized then token-overlap (>= 0.8) matching with city/state corroboration, verbatim-only writes, empty-designation skip (no NULL-clobber), add-only plus absent-row report (never auto-clears). New exports: `normalizeClubName`, `tokenOverlap`, `resolveBipocHeaderIndexes`, `matchExistingClub`.
  - Added `tests/sync-usaw-specialty-clubs.test.js` (15 tests passing): `Blaze` vs `Ablaze` non-match, `Brave Barbell N Sprinkles` vs `Brave Barbells N Sprinkles WLC` Cary-corroborated match, `Barbarian Barbell` canonical match, fill-only-if-empty contact guard (`Ablaze`/`Jason Anderson` regression), header-resolution abort behavior, row-count-abort guard.
  - `Ablaze Barbell` contact/instagram decontamination (`migrations/fix-ablaze-contact-decontamination-2026-09-28.sql` — generated, NOT yet applied; run manually per project protocol, then `migrations/verify-ablaze-contact-decontamination-2026-09-28.sql`): full-row forensics proved `contact_name='Jason Anderson'` + `instagram='@blazebarbell'` on Ablaze were Blaze's values cross-written by the pre-patch overwrite semantics, while `email='Knight.jcr@gmail.com'`, Fort Walton Beach address, `Florida` state/Weightlifting State Organization (WSO)/coordinates are genuine Ablaze data and preserved. Synchronizer `contact_name`/`instagram` changed to fill-only-if-empty so a future false match can never clobber a real contact.
  - Quarantine phase for the 14 remaining extras (`docs/USAW_SPECIALTY_CLUBS_QUARANTINE_2026-09-28.md`, forensic input only, no clearing migration): zero GitHub Actions runs have ever fired for this pipeline (0 workflow runs; schedule first eligible 2026-10-01), so the 2026-09-25 population was a local `node` run and no run log exists — "likely delisted" labels withdrawn, all 14 stay quarantined suspects (frontend: do not render as vetted) pending proof against the live row or USAW. `Desert Dome Weightlifting` (country-in-address-cell) and `ISA Barbell Club` (designation with no live counterpart) flagged for manual review. `Monument Weightlifting` NOT manually inserted per owner ruling — reserved as the pipeline acceptance test (expected: NEW STUB verbatim incl. `&` contact, flags frozen).
  - Pre-push hardening: BIPOC-table row-count assertion (abort below 20 data rows — a thin parse is a failure, never a delisting event), missing-table now throws instead of returning an empty diff, dry-run-first acceptance protocol documented in the workflow file.
  - Reproduction proof (2026-09-28, old committed script at 833fa8d stashed back to HEAD, `--bipoc --dry-run`): 24 total rows parsed, 21 matched, 2 new stubs (Brave variant + Monument), zero of the 14 suspects produced — current page cannot generate them, so they were added by mistake in the 2026-09-25 local run. Hardened script dry-run same session: 23 processed, Monument NEW STUB verbatim, 14 in ABSENT REPORT with zero writes. Clearing migration `migrations/clear-usaw-specialty-14-suspects-2026-09-28.sql` generated (designation + flags only, base data preserved, no deletes) — run manually per protocol, then `migrations/verify-clear-usaw-specialty-14-suspects-2026-09-28.sql`.
  - Live pipeline run 2026-09-28 4:28 PM Eastern Daylight Time (EDT): 22 matched + Monument inserted verbatim (user-applied clearing migration confirmed — designated count 23). Absent-report keying fixed the same session: report now keys on `normalizeClubName` instead of raw lowercase, so the 4 canonical-variant rows (`BARBARIAN BARBELL CLUB`, `CHFP WEIGHTLIFTING CLUB`, `Industrial Strength WLC`, `Brave Barbells N Sprinkles WLC`) no longer false-positive. Local dry-run after fix: 23/23 matched, 0 stubs, empty absent-report (silent = clean). Tests now 24 passing.
  - Residual flag zeroing (`migrations/zero-usaw-specialty-flags-2026-09-28.sql` — generated, NOT yet applied; run manually per project protocol, then `migrations/verify-zero-usaw-specialty-flags-2026-09-28.sql`): frontend verification caught that the freeze preserved pre-patch token-inferred `true` values — 20 of 23 designated rows still read `is_bipoc_owned`/`is_lgbtqia_owned = true` live (e.g. Barbarian `true/true`), only Blaze/Brightside/Monument were false. Every surviving `true` originated from the prohibited 2026-09-25 local-run inference (`/black|brown|latina|.../`, `/lgbtqia|lgbt/`). Migration zeroes both flags on all rows with `community_designation IS NOT NULL` (guarded `UPDATE`, touches flags + `updated_at` only; designations, contacts, base data untouched; no flags set true; no deletes).
  - Frontend contract: badges render `community_designation` verbatim text-only; filter pills must match on designation text, not deprecated flags. Zero flag values newly set to true by this change.

## [Added] - 2026-09-25 (Eastern Time)

- **Automated USA Weightlifting (USAW) Club Geocoding & Weightlifting State Organization (WSO) Assignment (`.github/workflows/usaw-daily-wso-club-directory-pipeline.yml`)**:
  - Integrated `scripts/geographic/club-geocoder.js` and `scripts/geographic/club-wso-assigner.js --assign` into the daily USA Weightlifting (USAW) directory workflow following `club-scraper.js`.
  - Configured caching and smart precision checks so previously geocoded clubs (`score >= 6`) are skipped instantly, while newly discovered or stubbed community and collegiate clubs are geocoded via OpenStreetMap (OSM) Nominatim and assigned their corresponding WSO territories overnight.
  - Successfully executed local verification: 37 newly added clubs geocoded, 676 skipped, and 714 / 737 clubs assigned WSO geography (96.9% assignment rate, 100% high confidence).

- **USA Weightlifting (USAW) Specialty Clubs & Collegiate University Programs Synchronization (`migrations/add_specialty_clubs_and_university_programs.sql`, `scripts/production/sync-usaw-specialty-clubs.js`, `.github/workflows/usaw-specialty-clubs-pipeline.yml`)**:
  - Implemented schema additions to support USA Weightlifting (USAW) specialty directories:
    - Added community and contact columns to `public.usaw_clubs`: `contact_name`, `instagram`, `website_url`, `community_designation`, `is_bipoc_owned`, `is_lgbtqia_owned`.
    - Created dedicated collegiate table `public.usaw_university_programs` (`program_id`, `school_name`, `state`, `city`, `associated_usaw_club`, `instagram`, `website_url`, `source_sheet`) with relational foreign-key linking to `public.usaw_clubs(club_name)` and uniqueness constraint on `(school_name, state)`.
  - Authored standalone synchronizer script `scripts/production/sync-usaw-specialty-clubs.js`:
    - Dynamically discovers the active Content Management System (CMS) Contentstack Excel (`.xlsx`) download Uniform Resource Locator (URL) from `https://www.usaweightlifting.org/navigation/clubs/university-programs` and parses collegiate rosters across all 50 states.
    - Scrapes and parses the Black, Indigenous, and People of Color (BIPOC) and Lesbian, Gay, Bisexual, Transgender, Queer, Intersex, and Asexual+ (LGBTQIA+) club directory table from `https://www.usaweightlifting.org/club-wso/bipoc-lgbtqia-clubs`.
    - Automatically stubs missing collegiate/community clubs into `public.usaw_clubs` to ensure referential integrity while enriching existing clubs with community designations, contact persons, and social handles.
  - Deployed GitHub Actions (GHA) recurring workflow `.github/workflows/usaw-specialty-clubs-pipeline.yml` scheduled to run monthly on the 1st at 04:00 Universal Time Coordinated (UTC) / 00:00 Eastern Daylight Time (EDT) with manual dispatch support. NOTE (2026-09-28 correction): zero workflow runs had fired as of 2026-09-28 — the initial population below was a local `node` execution, not a pipeline run; no run log exists.
  - Executed initial database population locally on 2026-09-25: 62 collegiate university programs upserted, 15 existing clubs enriched, and 20 community clubs stubbed.

## [Fixed] - 2026-09-24 (Eastern Time)

- **Competition Scope Precision & Domestic Subdivision Separation (`scripts/production/federation-lookup.js`, `scripts/production/owlcms-importer.js`, `migrations/add_state_provincial_competition_scope.sql`)**:
  - Corrected competition scope derivation to strictly separate cross-border Regional Federations from domestic state/provincial subdivisions:
    - Multi-nation Regional & Intercontinental Regional bodies (`regional`, `intercontinental_regional`) map to `competition_scope = 'regional'`.
    - Domestic subdivisions (`regional_state_wso`, e.g., USA Weightlifting (USAW) Weightlifting State Organizations (WSOs), Canadian Provincial Federations) map to `competition_scope = 'state_provincial'`.
  - Authored standalone migration `migrations/add_state_provincial_competition_scope.sql` (generated for manual execution per protocol) to expand `public.owlcms_meets.competition_scope` CHECK constraint with `'state_provincial'`.
  - Updated `docs/GEOGRAPHY_ORGANIZER_CASCADE_API.md` contract documentation accordingly.

## [Added] - 2026-09-24 (Eastern Time)

- **Regional, Intercontinental & Masters Federation Taxonomy & Entity Expansion (`migrations/add_regional_and_masters_levels.sql` & `scripts/production/seed-vetted-regional-and-masters-federations.js` — applied and verified in live database)**:
  - Expanded `public.federation_registry.level` CHECK constraint with `global_international`, `intercontinental_regional`, and `regional` tiers while preserving backward compatibility with `international`.
  - Reclassified the International Weightlifting Federation (IWF) to `level = 'global_international'`.
  - Expanded `public.federation_affiliations.relationship_type` CHECK constraint to include `regional_confederation`, `intercontinental_confederation`, and `regional_member`.
  - Updated `public.list_federation_options` Remote Procedure Call (RPC) parameter validation and level matching to accept the new levels and support bidirectional compatibility between `international` and `global_international`.
  - Updated `scripts/production/federation-lookup.js` with `ALLOWED_LEVELS` and `SCOPE_BY_SANCTION_LEVEL` mappings (`global_international → international`, `intercontinental_regional / regional → regional`).
  - Enforced Rule 11 in `AGENTS.md` (Authentic Primary-Source Representation: Zero Artificial Identifiers), ensuring genuine real-world acronym collisions (such as Arabic Weightlifting Federation `AWF` vs Asian Weightlifting Federation `AWF` vs Australian Weightlifting Federation `AWF`) are modeled faithfully with authentic acronyms in `public.federation_localizations` and `short_code = NULL` on regional registry entities.
  - Ingested 23 vetted entities with complete localizations, primary-source citations, and verified affiliation edges:
    - 2 Global Masters: United Masters Weightlifting Federation (UMWF), International Masters Weightlifting Association (IMWA).
    - 3 Intercontinental Regional: Commonwealth Weightlifting Federation (CWF), Mediterranean Weightlifting Federation (MWF), Arabic Weightlifting Federation (AWF).
    - 18 Regional: South American Weightlifting Confederation (CSLP), Central American and Caribbean Weightlifting Confederation (CCCLP), North American Weightlifting Committee (NAWC), Nordic Weightlifting Federation (NWF), Visegrad Four Weightlifting Federation (V4WF), European Union Weightlifting Confederation (EUWC), Small States of Europe Weightlifting Commission (SSEWC), South Asian Weightlifting Federation (SAWF), East Asian Weightlifting Federation (EAWF), West Asian Weightlifting Federation (WAWF), Central Asian Weightlifting Federation (CAWF), Southeast Asian Weightlifting Federation (SEAWF), Pacific Islands Weightlifting Federation (PIWF), and the 5 Weightlifting Federation of Africa (WFA) Zonal Federations (North, West, Central, East, South Zones).
  - Shipped verification script `migrations/verify-regional-and-masters-federations.sql` verifying 100% data and ranking integrity.

## [Fixed] - 2026-09-22 (Eastern Time)

- **Affiliations-Aware Parent Filter for Cascade Options — Ecuador Missing Under the Pan American Weightlifting Federation (PAWF) (`migrations/create_federation_cascade_rpcs.sql` — re-generate `list_federation_options` with the affiliations-aware parent filter; generated, NOT yet applied since this fix; run manually per project protocol, then `migrations/verify-federation-cascade-rpcs.sql` blocks 10–11)**:
  - Root cause (frontend report, confirmed): all 198 National Governing Bodies (NGBs) carry `parent_federation_id = NULL` — their dual membership (Edge: `international_member` to the International Weightlifting Federation (IWF); Edge: `continental_member` to their confederation) lives exclusively in `public.federation_affiliations`. The deployed `list_federation_options` filtered parents with `f.parent_federation_id = p_parent_id` only, so `level=national&parent_id=<PAWF>` returned 0 rows (Ecuador and all 39 sibling members absent).
  - Fix in the Remote Procedure Call (RPC): the parent predicate now also accepts an `EXISTS` on an active, Point-in-Time (PIT)-filtered `federation_affiliations` edge (`fa.child_id = f.id AND fa.parent_id = p_parent_id`, null-tolerant `effective_start`/`effective_end` against `v_target`). Applied at every level, not just `national` — the legacy column remains a fast-path only.
  - Parity fix in the HTTP path (`scripts/production/federation-lookup.js` `listFederationOptions`): the PostgREST query no longer hard-filters `.eq('parent_federation_id', …)`; it unions legacy-column children with edge `child_id`s (`is_active`, PIT-window filtered) before display-name enrichment, keeping `GET /api/federations/options` field-for-field equivalent to the RPC.
  - `docs/GEOGRAPHY_ORGANIZER_CASCADE_API.md` §2 `parent_id` row and §8.1 updated to document the affiliations-aware semantics.
  - Verification additions: `migrations/verify-federation-cascade-rpcs.sql` blocks 10–11 assert PAWF national options = active PAWF `continental_member` edge count (40) with Ecuador present, with and without a PIT date.
  - First manual run (2026-09-22): counts confirmed 40/40/40 — the affiliations-aware filter is deployed and correct; both `has_ecuador` assertions returned `false` and block 2 returned 0 rows due to faulty test predicates, now corrected: Ecuador's canonical name is Spanish (`Federación Ecuatoriana de Levantamiento de Pesas`, so `LIKE '%ecuador%'` never matches — presence now checked via `short_code = 'ECU'` / exact alias `'ecuador'`), and `information_schema.role_routine_grants` stores the bare routine name in `routine_name`, not `specific_name` (which holds the internal signature string).

## [Fixed] - 2026-09-22 (Eastern Time)

- **Recognised-Autonomy Model: Continental Confederations Are Not Subordinate to the International Weightlifting Federation (IWF) (`migrations/remove-continental-confederation-parent-edges-2026-09-22.sql` — applied manually 2026-09-22 after review, per project protocol; verified `0` remaining edges, 5 Continentals at `0` outgoing, Fédération d'haltérophilie du Québec (FHQ) exactly 3 rows with no depth-3 hop)**:
  - Removes the 5 `continental_confederation -> International Weightlifting Federation (IWF)` edges (Asian Weightlifting Federation (AWF), European Weightlifting Federation (EWF), Oceania Weightlifting Federation (OWF), Pan American Weightlifting Federation (PAWF), Weightlifting Federation of Africa (WFA)) that mis-modeled autonomous recognition as subordination. Continentals become roots alongside the International Weightlifting Federation (IWF); National Governing Bodies (NGBs) keep dual direct membership (`international_member` + `continental_member`).
  - A hop in `public.federation_affiliations` now means "affiliated with / recognised by", never "subordinate to", unless the edge type is explicitly hierarchical (e.g. `regional_subdivision`).
  - `scripts/production/seed-vetted-baseline.js` no longer seeds these edges (re-seeding cannot resurrect them); wording updated in `scripts/production/federation-lookup.js`, `docs/GEOGRAPHY_ORGANIZER_CASCADE_API.md` (§3, §8.2), and `migrations/create_federation_cascade_rpcs.sql`.
  - Supersedes `migrations/verify-affiliation-verification-2026-09-21.sql` §4 (expected `IWF continental_confederation=5`, now `0`).
  - Read-only verification companion: `migrations/verify-remove-continental-confederation-edges-2026-09-22.sql` (zero remaining edges, continental root status, Weightlifting Canada Haltérophilie (WCH) dual membership, Fédération d'haltérophilie du Québec (FHQ) exactly 3 rows with no depth-3 hop).

## [Added] - 2026-09-22 (Eastern Time)

- **Federation Cascade Supabase RPCs (`migrations/create_federation_cascade_rpcs.sql` — applied manually 2026-09-22 after review, per project protocol; verified via the read-only companion script: functions exist, counts match, parent/PIT/pagination pass, P0002 error path confirmed)**:
  - `public.list_federation_options(p_level, p_parent_id, p_query, p_as_of_date, p_limit, p_offset)` — Point-in-Time (PIT)-filtered cascade option lists (level- and parent-constrained, explicit `total_count`, clamped pagination 1–200, JSONB `display_names`) so direct service-role callers (the owanalytics.org frontend gateway) can use `supabase.rpc()` instead of proxying through the port-8890 upload server.
  - `public.get_federation_lineage(p_entity_id, p_as_of_date)` — recursive multi-parent lineage walk over `federation_affiliations` (depth cap 6, cycle-guarded, PIT edge filtering, `is_root` flag); unknown id raises `P0002`, absent affiliations return an empty set.
  - `EXECUTE` granted to `anon, authenticated, service_role`, mirroring the deployed `search_federations` convention. The HTTP routes on the upload server remain for the importer's own pipeline; the RPC surface, the client-side resolve recipe over `search_federations`, and PostgREST fallback patterns are documented in `docs/GEOGRAPHY_ORGANIZER_CASCADE_API.md` §8.
  - Read-only verification companion: `migrations/verify-federation-cascade-rpcs.sql`.


## [Added] - 2026-09-21 (Eastern Time)

- **Geographic/Organizer Cascade & Competition-Scope Backend Support (`migrations/add_owlcms_geography_organizer_scope.sql` — applied manually 2026-09-21 after review, per project protocol; verified via the read-only companion script)**:
  - Adds `venue`, `host_country_code`, `organizer_federation_id`, `competition_scope` (check-constrained to international/continental/national/regional/local/unknown), `scope_evidence`, `geography_inference`, and `uploader_selections` columns to `public.owlcms_meets` so host geography, organizer identity, and competition scope stop being conflated with the legacy free-text `country`/`organizer` columns.
  - Creates `public.owlcms_meet_teams` (team_code, team_name, team_kind: delegation/subdivision/club/unknown, raw JSONB) with a NULL-tolerant deduplication unique index, moving per-competition team/delegation representation off the permanent `owlcms_lifters.club_name` column.
  - Applies the deployed `owlcms_grants.sql` access pattern: Row Level Security (RLS) enabled, public read policy, service-role-only writes. Historical rows are left NULL — no backfill, and no federation registry rows are seeded.
  - Ships a read-only companion verification script (`migrations/verify-owlcms-geography-organizer-scope.sql`).
- **Venue/Country Conflation Fix (`scripts/production/owlcms-importer.js`)**:
  - `competition.competitionSite` (verified venue free-text: school names, street addresses, sometimes a city) is now stored in `owlcms_meets.venue` and can never land in `country`. Verified previously: 4/4 deployed meet rows held venue strings in `country`.
  - Organizer resolution is now SEARCH-ONLY with explicit statuses (`no_match | unique | ambiguous | lookup_failed`); unmatched club organizers are recorded as evidence and never auto-inserted into the registry (no pre-seeding). Adoption requires exact-tier matches (match_rank >= 90).
  - `competition_scope` is derived conservatively from the sanctioning federation's registry level only; deduplicated `(recordFederation, recordName)` record sets and team analysis are stored as corroboration in `scope_evidence` and never upgrade the scope. Club team names never prove a local event.
  - Per-meet teams are captured (JSONv2 `teams[]` by code, legacy `athlete.team` strings), with `team_kind = 'delegation'` assigned only to unambiguous 3-letter uppercase codes.
  - Dry-run mode is now strictly read-only: federation resolution (which can auto-discover registry rows) is skipped during dry-runs.
  - New inference helpers (`extractMeetTeams`, `extractRecordEvidence`, `inferCompetitionScope`, `classifyTeamKind`, `summarizeCandidates`, `classifyCandidates`) are exported for testability.
- **Federation Cascade Lookup API (`scripts/production/federation-lookup.js` + `scripts/production/owlcms-upload-server.js`)**:
  - `GET /api/federations/options` — PIT-filtered, parent-constrained option lists with explicit `total_count`/`has_more` pagination (fixes the hard `LIMIT 10` silent truncation of `search_federations`).
  - `GET /api/federations/lineage/:id` — full multi-parent lineage walk over affiliation edges with `as_of_date` Point-in-Time (PIT) filtering (the governance route lacks date filtering).
  - `POST /api/federations/resolve` — batch search-only resolution (organizer, federation, host country, deduplicated record federations, team names) with explicit `no_match | unique | ambiguous | missing_in_source` statuses and evidence.
  - `POST /api/upload-owlcms` accepts an optional `uploaderSelections` object persisted to `owlcms_meets.uploader_selections`, keeping uploader-confirmed selections permanently distinguishable from server inference.
  - Full contract documented in `docs/GEOGRAPHY_ORGANIZER_CASCADE_API.md` (includes the collaborator-website security model: application API only; anon-key database reads are RLS-blocked).

## [Added] - 2026-09-20 (Eastern Time)

- **Canadian Provinces & Territories Living Registry (`scripts/production/seed-vetted-canadian-provinces.js`)**:
  - Populated all 13 Canadian regional bodies under Weightlifting Canada Haltérophilie (WCH) with `short_code = NULL` (maintaining parity with USAW WSOs) and `level = 'regional_state_wso'`.
  - Enriched existing Fédération d'haltérophilie du Québec (FHQ) record with official websites, bilingual aliases (`Québec`, `Quebec`), and two-letter code `QC`.
  - Mapped verified corporate names and domains for 9 incorporated Provincial Associations, while registering Yukon and the non-corporate jurisdictions (Northwest Territories, Nunavut, Prince Edward Island) sourced from the Weightlifting Canada Haltérophilie Athletes' Council.
  - Linked all 13 entities via `public.federation_affiliations` with `relationship_type = 'regional_subdivision'`.

## [Fixed] - 2026-09-20 (Eastern Time)

- **USA Weightlifting (USAW) Daily Meet Scraper (`scripts/production/meet_scraper.js`)**:
  - Hardened `setResultsPerPage` against timing race conditions on GitHub Actions (GHA) virtual machine runners by adding explicit `waitForSelector` guards on dropdown triggers and menu items.
  - Added non-blocking error handling and fallback so timing delays log a warning and proceed with default pagination rather than terminating the daily ingestion pipeline.
- **Federation Search RPC Ranking & Short Query Substring Guard (`migrations/fix_search_federations_ranking.sql`)**:
  - Resolved an ordering defect in `public.search_federations` where PostgreSQL `DISTINCT ON (c.id)` emitted candidate results ordered by Universally Unique Identifier (UUID) alphanumeric string value rather than `match_rank DESC`.
  - Wrapped deduplicated candidates in an outer query explicitly sorted by `match_rank DESC, is_temporally_exact DESC, is_verified DESC, canonical_name ASC`.
  - Added a character-length guard on substring matching (`length(trim(query_text)) >= 3`) to prevent two-letter queries (e.g. `AB`, `ON`, `SK`, `NS`) from matching inside unrelated words like "Association" or "Federation".

## [Added] - 2026-09-19 (Eastern Time)

- **Longitudinal Living Federation Registry (`migrations/create_longitudinal_federation_registry.sql`)**:
  - Restructured federation governance into a multi-table temporal model: `public.federation_registry`, `public.federation_localizations`, `public.federation_affiliations`, and `public.federation_headquarters`.
  - Added temporal boundaries (`valid_from`, `valid_until`), `name_type`, and mandatory `citation` references to `federation_localizations`.
  - Added headquarters relocation tracking (`public.federation_headquarters`) for historical administrative seats.
  - Implemented Point-in-Time ranked search RPC `public.search_federations(query_text TEXT, as_of_date DATE DEFAULT CURRENT_DATE)` prioritizing names and acronyms actively valid on competition dates (Rank 100 temporally exact vs. Rank 85 historical match).
  - Seeded vetted baseline: Apex International (IWF with historical French names `FIH`, `FIHC`, `FHI` and Budapest → Lausanne relocation history) + 5 Continental Confederations (PAWF, EWF, AWF, WFA, OWF) with bidirectional affiliation edges (`scripts/production/seed-vetted-baseline.js`).
  - Seeded vetted National Governing Bodies (Batch 2): USA Weightlifting (`USAW` with historical `USWF` and dual IWF + PAWF governance), Weightlifting Canada Haltérophilie (`WCH` with historical `CWFHC` and dual IWF + PAWF governance), and Fédération d'haltérophilie du Québec (`FHQ` under WCH) (`scripts/production/seed-vetted-batch2.js`).
  - Linked active owlcms meets (Meet 1 → WCH, Meets 2 & 3 → FHQ).

## [Added] - 2026-09-18 (Eastern Time)

- **Admin Review Queue & Daily Pipeline Integration (`public.admin_review_queue`)**:
  - Established unified PostgreSQL table `public.admin_review_queue` spanning all four data quality and identity resolution streams: `cross_federation`, `homonym_split`, `name_change_merge`, and `iwf_duplicate`.
  - Created [`scripts/production/populate-admin-review-queue.js`](file:///c:/Users/PB/Desktop/Bost%20Laboratory%20Services/Weightlifting/weightlifting-database/scripts/production/populate-admin-review-queue.js) to stage baseline historical candidates: 1,103 homonym splits, 169 USAW name change merges, and 14 IWF duplicate records.
  - Created [`scripts/production/scan-usaw-name-changes.js`](file:///c:/Users/PB/Desktop/Bost%20Laboratory%20Services/Weightlifting/weightlifting-database/scripts/production/scan-usaw-name-changes.js) to detect shared USAW membership numbers across differing surnames.
  - Wired Step 8 into [`scripts/maintenance/daily_scraper.js`](file:///c:/Users/PB/Desktop/Bost%20Laboratory%20Services/Weightlifting/weightlifting-database/scripts/maintenance/daily_scraper.js) to automatically run the name change scan during the daily USAW scrape.
  - Updated [`scripts/analysis/contamination-cleanup-master.js`](file:///c:/Users/PB/Desktop/Bost%20Laboratory%20Services/Weightlifting/weightlifting-database/scripts/analysis/contamination-cleanup-master.js) to automatically stage newly identified homonym collisions directly into `public.admin_review_queue` during daily 4:00 AM EST runs.
  - Updated [`scripts/production/link-new-iwf-athletes.js`](file:///c:/Users/PB/Desktop/Bost%20Laboratory%20Services/Weightlifting/weightlifting-database/scripts/production/link-new-iwf-athletes.js) to capture ambiguous IWF ↔ USAW and IWF ↔ OWLCMS candidates and stage them into `public.admin_review_queue` with deduplication during daily 5:00 PM EST runs.

- **Living Federation & Regional Registry (`migrations/create_federation_registry.sql`)**:
  - Created `public.federation_registry` table with hierarchical parent-child relationships (`parent_federation_id`), ISO-3 country codes, level classifications (`international`, `continental`, `national`, `regional_state_wso`, `club`), and GIN-indexed `known_aliases` array.
  - Implemented ranked search RPC `public.search_federations(query_text TEXT)` returning weighted matches (Rank 100 exact alias, Rank 90 short code, Rank 80 canonical name, Rank 70 alias substring).
  - Added foreign key column `federation_id UUID REFERENCES public.federation_registry(id) ON DELETE SET NULL` to `public.owlcms_meets`.

- **Governing Body Seeding & USAW WSO Migration (`scripts/production/seed-federation-registry.js`)**:
  - Migrated all 26 existing USAW WSOs from `usaw_wso_information` into `federation_registry` under USAW.
  - Seeded Canada (Weightlifting Canada Haltérophilie / WCH) + 10 provincial associations (OWA, FHQ, BCWA, etc.).
  - Seeded Brazil (CBLP) + 7 state federations (FELP / São Paulo, FEPERJ / Rio de Janeiro, etc.).
  - Seeded international/continental bodies (IWF, PAWF, EWF) and Latin American NGBs (Colombia, Mexico, Ecuador, Venezuela, Peru).

- **Federation Auto-Discovery & Importer Integration (`scripts/production/federation-resolver.js` & `scripts/production/owlcms-importer.js`)**:
  - Added resolution utility supporting high-confidence matching and non-destructive auto-discovery (`is_verified = false`) for unseen bodies to guarantee zero upload failures.
  - Integrated canonical federation resolution into `owlcms-importer.js` to link uploaded meets directly to their canonical governing body.

## [Added] - 2026-09-16 (Eastern Time)

- **Full Symmetrical Identity Pairing Pipelines (`USAW ↔ OWLCMS` and `IWF ↔ OWLCMS`)**:
  - Built `scripts/production/link-new-usaw-athletes.js` to cross-reference newly ingested/scraped USAW lifters against existing OWLCMS lifters under strict universal demographic anchoring `(gender, birth_year)`.
  - Added Step 6c & Step 7 to `scripts/maintenance/daily_scraper.js` to automatically reconcile newly scraped USAW meets against OWLCMS athlete profiles.
  - Implemented Phase 3 (`IWF ↔ OWLCMS`) in `scripts/production/link-new-iwf-athletes.js` and `scripts/maintenance/link_iwf_usaw_athletes.js` to evaluate incoming IWF athletes against OWLCMS lifters.
  - Enforced pairwise alias integrity (`check_alias_type = 2`) and automated static shard generation (`assembler.js`) across all new cross-federation links.

## [Fixed] - 2026-09-16 (Eastern Time)


- **Universal Demographic Candidate Retrieval for USAW (`scripts/production/link-new-owlcms-athletes.js`)**:
  - Replaced unanchored `lastName`-only query with strict demographic gate `(gender, birth_year, lastName)` on `usaw_meet_results`.
  - Eliminated arbitrary `.limit(10)` truncation that previously discarded valid candidates sharing common American surnames (e.g. Jones, Smith).
  - Brought USAW candidate discovery into 100% architectural symmetry with IWF candidate retrieval.

- **Multi-Federation Peer Parity & Graph Enrichment (`scripts/production/link-new-owlcms-athletes.js`)**:
  - Eliminated single-destination routing and mutual erasure logic (`iwf_db_lifter_id: resolvedUsawId ? null : resolvedIwfId`).
  - Decoupled candidate discovery into independent USAW and IWF evaluation loops so that dual-federation athletes (competing both in USAW domestic and IWF international circuits) link to both profiles simultaneously.
  - Refactored candidate filter to allow re-evaluation and graph enrichment across already-linked athletes.
  - Refactored alias persistence to insert distinct pairwise edges (strictly enforcing PostgreSQL `check_alias_type = 2`) for dual-federation athletes (`USAW ── OWLCMS` and `IWF ── OWLCMS`) rather than invalid 3-way rows.


## [Fixed] - 2026-09-15 (Eastern Time)

- **OWLCMS Daemon Signal Listener Reconnect Leak (`scripts/production/owlcms-event-daemon.js`)**:
  - Moved `process.on('SIGINT')` and `process.on('SIGTERM')` listeners and graceful shutdown handlers to top-level scope.
  - Eliminated `MaxListenersExceededWarning` during automated PostgreSQL reconnect loops.

## [Changed] - 2026-09-15 (Eastern Time)

- **OWLCMS Database-Driven Review Queue Support (`owlcms_lifters` & `link-new-owlcms-athletes.js`)**:
  - Added schema columns `review_candidate JSONB` and `rejected_candidate_ids JSONB DEFAULT '[]'::jsonb` to `public.owlcms_lifters`.
  - Updated linker script to persist candidate type, ID, name, score, and breakdown into `review_candidate` on `REVIEW_NEEDED`.
  - Added automated candidate skipping for any candidate ID present in `rejected_candidate_ids` or `OWLCMS_BLACKLIST_MAP`.
  - Automatically clears `review_candidate` upon transition to `LINKED` or `ISOLATED`.

- **OWLCMS Event-Driven Automation Daemon (`scripts/production/owlcms-event-daemon.js`)**:
  - Implemented persistent PostgreSQL `LISTEN / NOTIFY` daemon listening on channel `owlcms_pipeline_event`.
  - Added PostgreSQL notification triggers on `public.owlcms_lifters` (`link_status = 'PENDING'`) and `public.athlete_aliases` to wake up the worker instantly upon database mutation.
  - Added 1500ms burst-write debouncer to cleanly handle multi-row meet uploads.
  - Added `"daemon:owlcms"` npm script.

- **OWLCMS Static Shard Assembler & Linker Trigger (`scripts/production/assembler.js` & `link-new-owlcms-athletes.js`)**:
  - Added OWLCMS identity resolution and recursive alias traversal (`owlcms_lifter_id`, `owlcms_lifter_id_2`) to `generateAthlete()`.
  - Added `owlcms_results_agg` CTE assembling meet metadata, signed platform attempt weights, attempt timestamps, attempt efficiencies, bounce-back metrics, and `participations` JSONB.
  - Added `owlcms` directory output (`owlcms/${shard}/${id}.json.gz`) to Quad-Writer shard emitter alongside USAW, IWF, and internal IDs.
  - Wired automatic shard generation trigger into `link-new-owlcms-athletes.js` to execute for all newly linked athletes upon pipeline completion.

- **OWLCMS Meet 1 Athlete Mappings (`scripts/shared/athlete-mappings.js`)**:
  - Whitelisted Gabby DAHMER (`owlcms_lifter_id: 60` -> `iwf_db_lifter_id: 58931`) and Sasha MILLIN (`owlcms_lifter_id: 140` -> `usaw_lifter_id: 42566`).
  - Blacklisted Lexi FUNG (`owlcms_lifter_id: 8` -> `iwf_db_lifter_id: 58823`).

## [Changed] - 2026-09-14 (Eastern Time)

- **OWLCMS Manual Mappings Reset (`scripts/shared/athlete-mappings.js`)**:
  - Cleared `OWLCMS_MANUAL_MAP` and `OWLCMS_BLACKLIST_MAP` in preparation for a clean database re-import following quarantine standard establishment.

## [Fixed] - 2026-09-14 (Eastern Time)

- **Athlete Aliases Nullability & Linker Accounting (`athlete_aliases` & `link-new-owlcms-athletes.js`)**:
  - Dropped `NOT NULL` constraint on `athlete_aliases.iwf_db_lifter_id` in Supabase to allow pairwise rows where `iwf_db_lifter_id` is null (`USAW ── OWLCMS` and `OWLCMS ── OWLCMS`).
  - Corrected `linkedCount` counter in `scripts/production/link-new-owlcms-athletes.js` to only increment upon confirmed database insertion.

## [Added] - 2026-09-14 (Eastern Time)

- **OWLCMS Pipeline Runner & Concurrency Guard (`scripts/production/run-owlcms-pipeline.js` & `owlcms-upload-server.js`)**:
  - Implemented singleton pipeline runner with PID-verified mutex lock and auto-reclaim for crash resilience.
  - Added self-draining processing loop that automatically sweeps up newly ingested athletes if a meet finishes uploading while an existing linker run is active.
  - Added non-blocking trigger route `POST /api/pipeline/run` in `owlcms-upload-server.js` for instant frontend response.

- **OWLCMS Storage Bucket & Gzip Archival (`migrations/create_owlcms_storage_and_archive_columns.sql`)**:
  - Created private Supabase Storage bucket `owlcms-archives` (15 MB limit, gzip MIME types).
  - Added archival metadata tracking columns to `public.owlcms_meets` (`raw_storage_path`, `raw_storage_bytes`, `raw_storage_hash`, `raw_payload_hash`) with lookup index.
  - Implemented async gzip (level 6) compression, SHA-256 dual checksum generation, and automated storage upload in `scripts/production/owlcms-importer.js`.

- **OWLCMS Cross-Federation Athlete Linking (`migrations/add_owlcms_to_athlete_aliases.sql` & `scripts/production/link-new-owlcms-athletes.js`)**:
  - Extended `public.athlete_aliases` with `owlcms_lifter_id` and `owlcms_lifter_id_2` under a normalized pairwise link model (`= 2` IDs per row) to support multiple OWLCMS meet records linking to the same USAW or IWF profile without collision.
  - Implemented multi-signal matching engine using demographic gating (exact birth year + gender), tokenized name overlap (swallowing middle names), and physics/performance delta verification.
  - Verified 100/100 high-confidence match on Aurora van Ulft (`owlcms_lifter_id: 190` -> `usaw_lifter_id: 201241` / `iwf_db_lifter_id: 59809`).
  - Added `link_status` lifecycle column (`PENDING`, `LINKED`, `REVIEW_NEEDED`, `ISOLATED`) on `public.owlcms_lifters` (`migrations/add_owlcms_link_status_column.sql`) so routine runs automatically skip vetted isolated athletes.
  - Added `OWLCMS_MANUAL_MAP` and `OWLCMS_BLACKLIST_MAP` in `scripts/shared/athlete-mappings.js` for version-controlled manual overrides and candidate rejections.

## [Added] - 2026-09-13 (Eastern Time)

- **OWLCMS Analytics & Sabermetrics Suite (`migrations/add_owlcms_analytics_columns.sql`)**:
  - Added full GAMX breakdown suite (`gamx_u`, `gamx_a`, `gamx_masters`, `gamx_total`, `gamx_s`, `gamx_j`) to `owlcms_meet_results`.
  - Added Q-Scores suite (`qpoints`, `q_masters`, `q_youth`).
  - Added demographic context columns (`gender`, `birth_year`, `competition_age`) to drive calculations without joins.
  - Added attempt performance counters (`snatch_successful_attempts`, `cj_successful_attempts`, `total_successful_attempts`).
  - Added clutch recovery metrics (`bounce_back_snatch_2..3`, `bounce_back_cj_2..3`).
  - Added career Year-To-Date progression (`best_snatch_ytd`, `best_cj_ytd`, `best_total_ytd`).
  - Added automatic calculation trigger `calculate_owlcms_analytics()` and backfill logic.

## [Added] - 2026-09-12 (Eastern Time)

- **OWLCMS JSONv2 Ingestion Engine (`scripts/production/owlcms-importer.js`)**:
  - Implemented end-to-end parser and database importer for `owlcms` JSON Version 2 (`CompetitionDataV2`).
  - Added meet metadata normalization into `owlcms_meets`, preserving full competition configuration in `raw_payload`.
  - Added UTF-8 accent-preserving lifter profile insertion into `owlcms_lifters` with homonym isolation.
  - Implemented the Single Platform Appearance rule into `owlcms_meet_results`, mapping signed attempt values (+make, -miss), attempt timestamps, and all multi-championship standings into `participations` JSONB.
  - Added CLI runner (`npm run import:owlcms <file> [--dry-run]`).

- **OWLCMS Standalone Web Uploader (`scripts/production/owlcms-upload-server.js` & `public/owlcms-uploader.html`)**:
  - Built Express web server and drag-and-drop web UI on port 8890 (`npm run uploader`).
  - Added client-side format validation, metadata preview (dates, venue, lifter count), and real-time upload progress reporting.
  - Implemented `POST /api/upload-owlcms` ingestion endpoint.

- **Next.js 15 Integration Package (`docs/OWLCMS_FRONTEND_INTEGRATION.md`)**:
  - Created drop-in React 19/TypeScript component (`OwlcmsUploader.tsx`) and Next.js 15 API Route (`app/api/owlcms/upload/route.ts`) for the production frontend (`weightlifting-db`).
