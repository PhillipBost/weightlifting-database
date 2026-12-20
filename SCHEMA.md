# Database Schema Documentation

> [!IMPORTANT]
> This document is the **definitive source** for the database schema, based on the provided SQL definition.
> Last Updated: 2026-02-03

## USAW Tables (National)

### `usaw_meets`

Stores details for USA Weightlifting sanctioned competitions.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `meet_id` | `bigint` | **PK**, NOT NULL | Primary Key |
| `Meet` | `text` | NOT NULL | Meet Name |
| `Level` | `text` | | |
| `Date` | `date` | | |
| `Results` | `integer` | | |
| `URL` | `text` | | |
| `batch_id` | `text` | | |
| `scraped_date` | `timestamp` | | |
| `meet_internal_id` | `integer` | | |
| `address` | `text` | | |
| `street_address` | `text` | | |
| `city` | `text` | | |
| `state` | `text` | | |
| `zip_code` | `text` | | |
| `country` | `text` | | |
| `latitude` | `numeric` | | |
| `longitude` | `numeric` | | |
| `elevation_meters` | `numeric` | | |
| `elevation_source` | `text` | | |
| `elevation_fetched_at` | `timestamp with time zone` | | |
| `geocode_display_name` | `text` | | |
| `geocode_precision_score` | `integer` | | |
| `geocode_success` | `boolean` | DEFAULT false | |
| `geocode_error` | `text` | | |
| `geocode_strategy_used` | `text` | | |
| `location_text` | `text` | | |
| `date_range` | `text` | | |
| `wso_geography` | `text` | | |

### `usaw_meet_listings`

Stores upcoming meet announcements scraped from Sport80, potentially before they have results. Acts as the parent for `usaw_meet_entries`.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `listing_id` | `integer` | **PK**, SERIAL | |
| `meet_name` | `text` | NOT NULL | |
| `event_date` | `text` | | Date or range string from source |
| `date_range` | `text` | | Original format |
| `meet_type` | `text` | | |
| `address` | `text` | | |
| `organizer` | `text` | | |
| `contact_phone` | `text` | | |
| `contact_email` | `text` | | |
| `registration_open` | `date` | | |
| `registration_close` | `date` | | |
| `entries_on_platform` | `text` | | |
| `has_entry_list` | `boolean` | DEFAULT false | |
| `meet_id` | `integer` | **FK** | References `usaw_meets(meet_id)` |
| `entry_count` | `integer` | DEFAULT 0 | Count of entries entries |
| `first_discovered_at` | `timestamp` | DEFAULT NOW() | |
| `last_seen_at` | `timestamp` | DEFAULT NOW() | |
| `last_scraped_at` | `timestamp` | | |

### `usaw_meet_entries`

Stores entry lists for upcoming and past meets scraped from Sport80.
> [!NOTE]
> Entries are linked to `usaw_meet_listings` via `listing_id`.
> Unique key constraint on `(listing_id, membership_number)`.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, NOT NULL | Generated ALWAYS AS IDENTITY |
| `listing_id` | `integer` | **FK**, NOT NULL | References `usaw_meet_listings(listing_id)` |
| `meet_id` | `bigint` | **Deprecated** | References `usaw_meets(meet_id)`. Use `listing_id`. |
| `athlete_id` | `bigint` | **FK** | References `usaw_lifters(lifter_id)` |
| `membership_number` | `text` | | USAW Membership Number |
| `first_name` | `text` | | |
| `last_name` | `text` | | |
| `state` | `text` | | |
| `birth_year` | `integer` | | |
| `weightlifting_age` | `integer` | | |
| `club` | `text` | | |
| `gender` | `text` | | |
| `division` | `text` | | |
| `weight_class` | `text` | | |
| `entry_total` | `numeric` | | |
| `created_at` | `timestamptz` | DEFAULT now() | |
| `updated_at` | `timestamptz` | DEFAULT now() | |

### `usaw_lifters`

Stores profiles for USAW athletes.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `lifter_id` | `bigint` | **PK**, NOT NULL | Default: `nextval('lifters_lifter_id_seq')` |
| `athlete_name` | `text` | NOT NULL | |
| `membership_number` | `integer` | | |
| `club_name` | `text` | | |
| `wso` | `text` | | |
| `national_rank` | `integer` | | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `updated_at` | `timestamp` | DEFAULT now() | |
| `internal_id` | `integer` | | |
| `internal_id_2`..`8` | `integer` | | Additional internal IDs |

### `usaw_meet_results`

Individual athlete results linked to meets.
> [!NOTE]
> Unique key constraint on `(meet_id, lifter_id, weight_class)`.
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `result_id` | `bigint` | **PK**, NOT NULL | Default: `nextval('meet_results_result_id_seq')` |
| `meet_id` | `bigint` | **FK**, NOT NULL | References `usaw_meets(meet_id)` |
| `lifter_id` | `bigint` | **FK**, NOT NULL | References `usaw_lifters(lifter_id)` |
| `meet_name` | `text` | | |
| `date` | `text` | | |
| `age_category` | `text` | | |
| `weight_class` | `text` | NOT NULL | |
| `lifter_name` | `text` | | |
| `body_weight_kg` | `text` | | |
| `snatch_lift_1`..`3` | `text` | | |
| `best_snatch` | `text` | | |
| `cj_lift_1`..`3` | `text` | | |
| `best_cj` | `text` | | |
| `total` | `text` | | |
| `competition_age` | `integer` | | |
| `qpoints` | `numeric` | | |
| `manual_override` | `boolean` | DEFAULT false | |
| `q_masters` | `numeric` | | |
| `q_youth` | `numeric` | | |
| `wso` | `varchar` | | |
| `club_name` | `varchar` | | |
| `updated_at` | `timestamp` | DEFAULT now() | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `gamx_u` | `numeric` | | |
| `gamx_a` | `numeric` | | |
| `gamx_masters` | `numeric` | | |
| `gamx_total` | `numeric` | | |
| `gamx_s` | `numeric` | | |
| `gamx_j` | `numeric` | | |
| `gamx_sm` | `numeric` | | Masters snatch score |
| `gamx_jm` | `numeric` | | Masters clean and jerk score |
| `gender` | `text` | | |
| `birth_year` | `integer` | | |
| `national_rank` | `integer` | | |
| `snatch_successful_attempts` | `integer` | | |
| `cj_successful_attempts` | `integer` | | |
| `total_successful_attempts` | `integer` | | |
| `best_snatch_ytd` | `integer` | | |
| `best_cj_ytd` | `integer` | | |
| `best_total_ytd` | `integer` | | |
| `bounce_back_snatch_2` | `boolean` | | |
| `bounce_back_snatch_3` | `boolean` | | |
| `bounce_back_cj_2` | `boolean` | | |
| `bounce_back_cj_3` | `boolean` | | |

### `usaw_clubs`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `club_name` | `text` | **PK**, NOT NULL | |
| `phone` | `text` | | |
| `created_at` | `timestamptz` | DEFAULT now() | |
| `updated_at` | `timestamptz` | DEFAULT now() | |
| `address` | `text` | | |
| `email` | `text` | | |
| `latitude` | `numeric` | | |
| `longitude` | `numeric` | | |
| `elevation_meters` | `numeric` | | |
| `geocode_display_name` | `text` | | |
| `geocode_success` | `boolean` | DEFAULT false | |
| `geocode_error` | `text` | | |
| `elevation_source` | `text` | | |
| `elevation_fetched_at` | `timestamptz` | | |
| `geocode_precision_score` | `numeric` | | |
| `geocode_strategy_used` | `text` | | |
| `wso_geography` | `text` | | |
| `recent_meets_count` | `integer` | DEFAULT 0 | |
| `active_lifters_count` | `integer` | DEFAULT 0 | |
| `analytics_updated_at` | `timestamptz` | DEFAULT now() | |
| `total_participations` | `integer` | DEFAULT 0 | |
| `activity_factor` | `numeric` | DEFAULT 0 | |
| `state` | `varchar` | | Extracted from address/coords |
| `contact_name` | `text` | | Contact person / owner / coach |
| `instagram` | `text` | | Instagram handle or profile URL |
| `website_url` | `text` | | Official club website URL |
| `community_designation` | `text` | | Verbatim source of truth: exact label as printed on the USAW BIPOC/LGBTQIA+ page (casing, "owned" suffix, slashes preserved). Never normalized or inferred. Frontend displays verbatim; filter pills match on this text, not on flags. |
| `is_bipoc_owned` | `boolean` | DEFAULT false, **DEPRECATED 2026-09-28** | Frozen. Never written by the synchronizer. Do not derive from `community_designation`. |
| `is_lgbtqia_owned` | `boolean` | DEFAULT false, **DEPRECATED 2026-09-28** | Frozen. Never written by the synchronizer. Do not derive from `community_designation`. |

### `usaw_university_programs`

Collegiate weightlifting programs tracked by USAW.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `program_id` | `integer` | **PK**, GENERATED ALWAYS AS IDENTITY | Primary Key |
| `school_name` | `text` | NOT NULL | University or College name |
| `state` | `text` | NOT NULL | State where university resides |
| `city` | `text` | | Campus city / municipality |
| `associated_usaw_club` | `text` | **FK** | References `usaw_clubs(club_name)` |
| `instagram` | `text` | | Team Instagram handle or link |
| `website_url` | `text` | | Team portal or university link |
| `source_sheet` | `text` | DEFAULT 'Website Updates' | Source Excel sheet name |
| `created_at` | `timestamptz` | DEFAULT now() | Creation timestamp |
| `updated_at` | `timestamptz` | DEFAULT now() | Update timestamp |

> [!NOTE]
> Unique key constraint `uq_usaw_university_programs` on `(school_name, state)`.

### `usaw_club_rolling_metrics`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, NOT NULL | Default: `nextval('club_rolling_metrics_id_seq')` |
| `club_name` | `varchar` | NOT NULL | |
| `snapshot_month` | `date` | NOT NULL | |
| `active_members_12mo` | `integer` | DEFAULT 0 | |
| `total_competitions_12mo` | `integer` | DEFAULT 0 | |
| `unique_lifters_12mo` | `integer` | DEFAULT 0 | |
| `calculated_at` | `timestamptz` | DEFAULT now() | |
| `activity_factor` | `numeric` | | |

### `usaw_meet_locations`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `integer` | **PK**, NOT NULL | Default: `nextval('meet_locations_id_seq')` |
| `meet_id` | `bigint` | **FK** | References `usaw_meets(meet_id)` |
| `meet_name` | `text` | | |
| `raw_address` | `text` | | |
| `street_address` | `text` | | |
| `city` | `text` | | |
| `state` | `text` | | |
| `zip_code` | `text` | | |
| `country` | `text` | | |
| `latitude` | `numeric` | | |
| `longitude` | `numeric` | | |
| `geocode_display_name` | `text` | | |
| `date_range` | `text` | | |
| `location_text` | `text` | | |
| `geocode_success` | `boolean` | | |
| `geocode_error` | `text` | | |
| `created_at` | `timestamptz` | DEFAULT now() | |
| `elevation_meters` | `numeric` | | |
| `elevation_fetched_at` | `timestamptz` | | |
| `elevation_source` | `varchar` | | |
| `geocode_precision_score` | `numeric` | | |

### `usaw_wso_information`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `wso_id` | `integer` | NOT NULL, UNIQUE | Default: `nextval('wso_information_wso_id_seq')` |
| `name` | `varchar` | **PK**, NOT NULL, UNIQUE | |
| `official_url` | `varchar` | | |
| `contact_email` | `varchar` | | |
| `geographic_type` | `varchar` | | |
| `states` | `ARRAY` | | |
| `counties` | `ARRAY` | | |
| `geographic_center_lat` | `numeric` | | |
| `geographic_center_lng` | `numeric` | | |
| `territory_geojson` | `jsonb` | | |
| `population_estimate` | `integer` | | |
| `active_status` | `boolean` | DEFAULT true | |
| `notes` | `text` | | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `updated_at` | `timestamp` | DEFAULT now() | |
| `barbell_clubs_count` | `integer` | DEFAULT 0 | |
| `recent_meets_count` | `integer` | DEFAULT 0 | |
| `active_lifters_count` | `integer` | DEFAULT 0 | |
| `estimated_population` | `bigint` | DEFAULT 0 | |
| `analytics_updated_at` | `timestamptz` | DEFAULT now() | |
| `total_participations` | `integer` | DEFAULT 0 | |
| `activity_factor` | `numeric` | DEFAULT 0 | |

---

## IWF Tables (International)

### `iwf_meets`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `db_meet_id` | `bigint` | **PK**, NOT NULL, UNIQUE | Generated ALWAYS AS IDENTITY |
| `iwf_event_id` | `bigint` | UNIQUE | Official IWF Event ID |
| `meet` | `text` | | |
| `level` | `text` | | |
| `date` | `text` | | |
| `results` | `integer` | | |
| `url` | `text` | | |
| `batch_id` | `text` | | |
| `scraped_date` | `timestamptz` | | |
| `created_at` | `timestamptz` | | |
| `updated_at` | `timestamptz` | | |

### `iwf_lifters`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `db_lifter_id` | `bigint` | **PK**, NOT NULL | Default: `nextval('iwf_lifters_db_lifter_id_seq')` |
| `athlete_name` | `text` | NOT NULL | |
| `gender` | `text` | | |
| `birth_year` | `integer` | | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `updated_at` | `timestamp` | DEFAULT now() | |
| `country_code` | `varchar` | | |
| `country_name` | `text` | | |
| `iwf_lifter_id` | `bigint` | UNIQUE | Official IWF Lifter ID |
| `iwf_athlete_url` | `text` | | |

### `iwf_meet_results`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `db_result_id` | `bigint` | **PK**, NOT NULL, UNIQUE | Generated ALWAYS AS IDENTITY |
| `db_lifter_id` | `bigint` | **FK**, NOT NULL | References `iwf_lifters(db_lifter_id)` |
| `db_meet_id` | `bigint` | **FK** | References `iwf_meets(db_meet_id)` |
| `meet_name` | `text` | | |
| `date` | `text` | | |
| `age_category` | `text` | | |
| `weight_class` | `text` | | |
| `lifter_name` | `text` | | |
| `body_weight_kg` | `text` | | |
| `snatch_lift_1`..`3` | `text` | | |
| `best_snatch` | `text` | | |
| `cj_lift_1`..`3` | `text` | | |
| `best_cj` | `text` | | |
| `total` | `text` | | |
| `snatch_successful_attempts` | `integer` | | |
| `cj_successful_attempts` | `integer` | | |
| `total_successful_attempts` | `integer` | | |
| `best_snatch_ytd` | `numeric` | | |
| `best_cj_ytd` | `numeric` | | |
| `best_total_ytd` | `numeric` | | |
| `bounce_back_snatch_2` | `boolean` | | |
| `bounce_back_snatch_3` | `boolean` | | |
| `bounce_back_cj_2` | `boolean` | | |
| `bounce_back_cj_3` | `boolean` | | |
| `gender` | `text` | | |
| `birth_year` | `integer` | | |
| `competition_age` | `integer` | | |
| `competition_group` | `varchar` | | |
| `rank` | `integer` | | |
| `qpoints` | `numeric` | | |
| `q_masters` | `numeric` | | |
| `q_youth` | `numeric` | | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `updated_at` | `timestamp` | DEFAULT now() | |
| `gamx_u` | `numeric` | | |
| `gamx_a` | `numeric` | | |
| `gamx_masters` | `numeric` | | |
| `gamx_total` | `numeric` | | |
| `gamx_s` | `numeric` | | |
| `gamx_j` | `numeric` | | |
| `gamx_sm` | `numeric` | | Masters snatch score |
| `gamx_jm` | `numeric` | | Masters clean and jerk score |
| `manual_override` | `boolean` | DEFAULT false | |
| `country_code` | `varchar` | | |
| `country_name` | `text` | | |

### `iwf_meet_locations`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `db_location_id` | `bigint` | **PK**, NOT NULL | Default: `nextval('iwf_meet_locations_db_location_id_seq')` |
| `iwf_meet_id` | `text` | **FK**, NOT NULL, UNIQUE | References `iwf_meets(iwf_meet_id)` |
| `address` | `text` | | |
| `location_text` | `text` | | |
| `date_range` | `text` | | |
| `latitude` | `numeric` | | |
| `longitude` | `numeric` | | |
| `country` | `text` | | |
| `city` | `text` | | |
| `venue_name` | `text` | | |
| `created_at` | `timestamp` | DEFAULT now() | |
| `updated_at` | `timestamp` | DEFAULT now() | |

### `iwf_sanctions`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **PK**, NOT NULL | Default: `gen_random_uuid()` |
| `name` | `text` | NOT NULL | |
| `gender` | `text` | | |
| `nation` | `text` | | |
| `start_date` | `text` | | |
| `end_date` | `text` | | Text because 'RETIRED' is possible |
| `event_type` | `text` | | |
| `substance` | `text` | | |
| `sanction_year_group` | `text` | | e.g. "2022" |
| `db_lifter_id` | `bigint` | | Link to `iwf_lifters.db_lifter_id` |
| `notes` | `text` | | |
| `duration` | `text` | | |
| `created_at` | `timestamptz` | DEFAULT now() | |

---

## GAMX Tables (Calculation Factors)

### `gamx_u_factors`

Factors for Age 7-20.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `age` | `integer` | NOT NULL | |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

### `gamx_a_factors`

Factors for Age 13-30.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `age` | `integer` | NOT NULL | |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

### `gamx_masters_factors`

Factors for Age 30-95.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `age` | `integer` | NOT NULL | |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

### `gamx_points_factors`

Factors for Senior Total (Weight based only).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

### `gamx_s_factors`

Factors for Snatch (Weight based only).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

### `gamx_j_factors`

Factors for Clean & Jerk (Weight based only).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, Generated Always | |
| `gender` | `text` | NOT NULL | 'm' or 'f' |
| `bodyweight` | `numeric` | NOT NULL | |
| `mu` | `numeric` | NOT NULL | |
| `sigma` | `numeric` | NOT NULL | |
| `nu` | `numeric` | NOT NULL | |

---

## Use & System Tables

### `profiles`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **PK**, NOT NULL | |
| `email` | `text` | NOT NULL | |
| `name` | `text` | | |
| `role` | `text` | NOT NULL, DEFAULT 'default' | |
| `created_at` | `timestamptz` | DEFAULT now() | |
| `updated_at` | `timestamptz` | DEFAULT now() | |

### `youth_factors`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `integer` | **PK**, NOT NULL | |
| `gender` | `text` | NOT NULL | |
| `bodyweight_kg` | `integer` | NOT NULL | |
| `age` | `integer` | NOT NULL | |
| `factor` | `numeric` | NOT NULL | |

### `q_masters_backfill_audit`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `audit_id` | `bigint` | **PK**, NOT NULL | |
| `result_id` | `bigint` | NOT NULL | |
| `lifter_name` | `text` | | |
| `gender` | `text` | | |
| `competition_age` | `integer` | | |
| `old_q_masters` | `numeric` | | |
| `new_q_masters` | `numeric` | | |
| `changed_at` | `timestamptz` | DEFAULT now() | |
| `batch_tag` | `text` | | |
| `source_table` | `text` | | |
| `source_pk` | `bigint` | | |
| `notes` | `text` | | |

### `test_github_actions`

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `integer` | **PK**, NOT NULL | |
| `test_run_timestamp` | `timestamptz` | DEFAULT now() | |
| `test_source` | `text` | NOT NULL | |
| `test_data` | `jsonb` | | |
| `created_at` | `timestamptz` | DEFAULT now() | |

---

## Issue Flagging, Ticketing & Public Record Annotations

Authoritative `public` schema tables and sequence for end-user issue flagging (GitHub Issue #8), future General Data Protection Regulation (GDPR) privacy requests (GitHub Issue #11), and administrator-controlled public record notices decoupled from static athlete and meet shards. Defined in `migrations/create_issue_ticketing_and_annotations_tables.sql`.

- **Sequence `public.issue_ticket_number_seq`**: `bigint` sequence starting at `1001` (`INCREMENT BY 1`, `CACHE 1`), owned by `public.issue_tickets.ticket_number`, generating formatted ticket references (`'OWL-' || nextval('public.issue_ticket_number_seq'::regclass)::text`).
- **Access Control**: Row-Level Security (RLS) is enabled on all four tables. Discretionary Access Control (DAC) grants revoke all privileges from `PUBLIC` and `anon` on `issue_tickets`, `issue_ticket_items`, `issue_ticket_events`, and `issue_ticket_number_seq`; `service_role` has full access and `authenticated` access is restricted via `public.is_admin(auth.uid())`. On `public_record_annotations`, `anon` and non-administrator `authenticated` roles may `SELECT` only rows where `is_active = true`, while `service_role` and administrators via `public.is_admin(auth.uid())` have full access.

### `issue_tickets`

Primary ticket header table (one row per submission). Maintains `updated_at` via `BEFORE UPDATE` trigger `trigger_update_issue_tickets_updated_at` calling `public.update_updated_at_column()`.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **Primary Key (PK)**, DEFAULT `gen_random_uuid()` | Universally Unique Identifier (UUID) primary key |
| `ticket_number` | `text` | NOT NULL, UNIQUE, DEFAULT `'OWL-' \|\| nextval('public.issue_ticket_number_seq'::regclass)::text` | Human-readable reference number (for example, `OWL-1001`) |
| `lookup_token_hash` | `text` | NOT NULL, UNIQUE, CHECK `length(btrim(lookup_token_hash)) >= 32` | Cryptographic hash (never plaintext) of the generated-once reusable tracking code |
| `ticket_type` | `text` | NOT NULL, DEFAULT `'data_correction'`, CHECK `IN ('data_correction', 'privacy_request')` | Discriminator separating data-correction reports from future General Data Protection Regulation (GDPR) privacy requests |
| `status` | `text` | NOT NULL, DEFAULT `'open'`, CHECK `IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')` | Ticket lifecycle state |
| `page_data_source` | `text` | NOT NULL, CHECK `~ '^[a-z0-9_-]{2,32}$'` | Lowercase source slug (for example, `'usaw'`, `'iwf'`, `'owlcms'`) |
| `page_entity_type` | `text` | NOT NULL, CHECK `IN ('athlete', 'meet')` | Entity type of the page where the ticket originated |
| `page_entity_id` | `text` | NOT NULL, CHECK `btrim(page_entity_id) <> ''` | Canonical entity identifier of the originating athlete or meet page |
| `page_url` | `text` | NOT NULL, CHECK `btrim(page_url) <> ''` | Relative Uniform Resource Locator (URL) path (for example, `/athlete/12345`) |
| `page_title_snapshot` | `text` | | Display title captured at submission time |
| `summary_notes` | `text` | | Overall narrative provided by the submitter |
| `reference_url` | `text` | | Optional official federation source Uniform Resource Locator (URL) |
| `submitted_by_user_id` | `uuid` | **Foreign Key (FK)** → `auth.users(id) ON DELETE SET NULL` | Authenticated submitter user identifier (nullable for anonymous submissions) |
| `submitted_by_role` | `text` | | Role snapshot at submission time (for example, `'admin'`, `'default'`, `'anonymous'`) |
| `admin_internal_notes` | `text` | | Strictly administrator-only triage notes; never exposed to reporters or public routes |
| `public_resolution_note` | `text` | | Resolution summary visible to the submitter |
| `resolved_by_user_id` | `uuid` | **FK** → `auth.users(id) ON DELETE SET NULL` | Administrator who resolved the ticket |
| `resolved_at` | `timestamptz` | | Resolution timestamp |
| `created_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Creation timestamp |
| `updated_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Auto-maintained update timestamp |

### `issue_ticket_items`

Child rows representing each flagged profile, metadata field, or cross-source competition result bundled into a single ticket.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **PK**, DEFAULT `gen_random_uuid()` | Universally Unique Identifier (UUID) primary key |
| `ticket_id` | `uuid` | NOT NULL, **FK** → `public.issue_tickets(id) ON DELETE CASCADE` | Parent ticket reference |
| `target_data_source` | `text` | NOT NULL, CHECK `~ '^[a-z0-9_-]{2,32}$'` | Lowercase source slug for the specific flagged target |
| `target_entity_type` | `text` | NOT NULL, CHECK `IN ('athlete_profile', 'athlete_name', 'athlete_metadata', 'meet_metadata', 'competition_result', 'missing_result', 'external_profile_link')` | Target classification |
| `target_entity_id` | `text` | CHECK `IS NULL OR btrim(target_entity_id) <> ''` | Canonical target identifier (nullable for `missing_result`) |
| `issue_category` | `text` | NOT NULL, CHECK `IN ('incorrect_result_data', 'combined_same_name_athletes', 'split_athlete_profiles', 'name_spelling', 'missing_results', 'duplicate_result', 'privacy_rectification', 'privacy_erasure', 'other')` | Issue category including future General Data Protection Regulation (GDPR) categories |
| `item_notes` | `text` | | Item-specific explanation or suggested correction |
| `target_snapshot` | `jsonb` | NOT NULL, DEFAULT `'{}'::jsonb`, CHECK `jsonb_typeof(target_snapshot) = 'object'` | Immutable JavaScript Object Notation Binary (JSONB) snapshot of displayed fields at flag time |
| `related_entities` | `jsonb` | NOT NULL, DEFAULT `'[]'::jsonb`, CHECK `jsonb_typeof(related_entities) = 'array'` | JavaScript Object Notation Binary (JSONB) array of Omnisearch-selected associated profiles or meets |
| `created_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Creation timestamp |

### Alias separation review & proactive conflict alerts

The owner-run migration `migrations/add_alias_review_resolution.sql` (extended by `migrations/extend_alias_review_multifederation_and_manual_staging.sql` and `migrations/add_multi_link_resolve_alias_review_and_snapshot_profiles.sql`) auto-stages `alias_decouple_review` for USA Weightlifting (USAW) combined-athlete reports (`issue_category = 'combined_same_name_athletes'`) across `external_profile_link`, `athlete_profile`, `athlete_name`, and `athlete_metadata`. The `BEFORE INSERT` trigger `snapshot_alias_review` routes `primary_entity_id` and `candidate_entity_id` by entity type (`usaw_lifters`, `iwf_lifters`, `owlcms_lifters`) and snapshots connected `usaw_profiles`, `iwf_profiles`, `owlcms_profiles`, `alias_edges` (with `matching_evaluations`), and optional `candidate_alias_id` for both `alias_decouple_review` and `usaw_transitive_collision`. A reported profile whose identity cannot be uniquely established against `public.usaw_lifters` is staged with a null `primary_entity_id`, `identity_unresolved: true`, and no selectable edges. Other review categories still require a primary identifier.

`public.rejected_athlete_aliases` stores the two sorted, federation-qualified endpoints, the review identifier, administrator, reason, and creation time. The alias trigger blocks automatic (`manual_override = false`) re-insertion of a stored pair (`ERRCODE = '23514'`), while explicit administrator `manual_override = true` clears the rejection entry. Only `service_role` has direct `SELECT`, `INSERT`, `UPDATE`, and `DELETE` privileges on the table (via owner-run migration `migrations/grant_rejected_athlete_aliases_service_role.sql`); ordinary callers cannot read or modify it.

`public.resolve_alias_review(p_review_id text, p_action text, p_selected_alias_id uuid, p_reason text, p_actor_id uuid, p_selected_alias_ids uuid[])` accepts `APPROVE_SEPARATION` or `VERIFY_NO_CHANGE` (and legacy lowercase aliases). One or more selected aliases (via `p_selected_alias_id`, `p_selected_alias_ids`, or both, coalesced and deduplicated) are required for `APPROVE_SEPARATION`, and none may be supplied for `VERIFY_NO_CHANGE`. The actor must be an administrator; an authenticated caller must match `auth.uid()`, while a trusted `service_role` caller supplies `p_actor_id`. When `evidence` includes `issue_ticket_id` or `issue_ticket_item_id`, `APPROVE_SEPARATION` still requires both to match an open ticket and item (any `target_data_source`, `target_entity_type`, or `issue_category`), while `VERIFY_NO_CHANGE` also resolves `PENDING` reviews whose linked ticket/item is already closed or missing without overwriting `public.issue_tickets` or inserting `public.issue_ticket_events` (`evidence->'alias_resolution'->>'ticket_update_skipped' = 'true'`); standalone manually staged reviews without ticket keys also resolve cleanly. Separation locks and pre-validates every requested edge under `FOR UPDATE` before severing any link (preventing partial deletions), records all rejected pairs, calls `public.decouple_athlete_alias`, updates federation-qualified evaluations, deduplicates affected athlete shards across USAW, IWF, and OWLCMS, persists `removed_aliases` in `evidence->'alias_resolution'`, and resolves the review and any open linked issue ticket in one transaction. A ticket closes (`resolved` or `verified_no_change`) only when all its items have resolved alias reviews; otherwise it remains `under_review` for manual completion. Ticket status changes are recorded in `public.issue_ticket_events`.

Proactive alerts also stage deduplicated `PENDING` rows in
`public.admin_review_queue` under:
- `shared_membership_number`: triggered on `public.usaw_lifters` when 2+
  distinct `lifter_id` rows share a non-null `membership_number`.
- `conflicting_shard_write`: staged by `scripts/production/assembler.js` when
  2+ distinct `usaw_lifters` compete for the same `<membership_number>` shard
  key or when a shard aggregates 2+ distinct USAW `internal_id` values without
  a verified `manual_override = true` alias.

The migration requires the existing issue-ticketing, alias-guard, evaluation,
shard-queue, and `RESOLVED` review-status migrations. The integration test
`tests/alias-review-resolution.sql` is owner-run on a disposable database; it
rolls back table changes but advances database sequences.

### Canonical Display Name Policies & Non-USAW Name Typo Resolution

The owner-run migration `migrations/add_canonical_display_name_and_non_usaw_name_typo_rpc.sql` adds two columns to `public.athlete_aliases`:
- `canonical_display_name` (`text`, nullable, `CHECK (canonical_display_name IS NULL OR btrim(canonical_display_name) <> '')`): Administrator-selected canonical display name taking precedence over raw cluster endpoint names during static athlete shard compilation (`scripts/production/assembler.js`).
- `suppress_alternate_name` (`boolean`, `NOT NULL DEFAULT false`): When `true`, non-canonical endpoint spellings on that alias edge are excluded from compiled `historical_names` so clerical typos are not displayed as `"Also competed as ..."`.

It also extends `public.alias_review_snapshot()` to include both fields in `alias_edges` and adds `public.resolve_name_typo_review(p_review_id text, p_action text, p_canonical_display_name text, p_suppress_original_name boolean, p_reason text, p_actor_id uuid)` to transactionally resolve Open Weightlifting Competition Management System (OWLCMS) (`primary_entity_type = 'owlcms_lifters'`) and International Weightlifting Federation (IWF) (`primary_entity_type = 'iwf_lifters'`) `data_hygiene_typo` reviews in `public.admin_review_queue` (standalone or clustered). On `APPROVE_CORRECTION`, the Remote Procedure Call (RPC) synchronizes `canonical_display_name` / `suppress_alternate_name` on connected `public.athlete_aliases` edges, persists `evidence->'name_typo_resolution'`, enqueues all affected entities into `public.athlete_shard_queue`, notifies `athlete_shard_event`, and updates any linked `public.issue_tickets` / `public.issue_ticket_events` rows. Raw source table `athlete_name` values remain untouched so future re-scrapes or re-uploads never revert administrator canonical display name selections.

### `v_owlcms_search_index_athletes` (Omnisearch Metadata View)

Defined in `migrations/sync_owlcms_lifters_latest_club_country_and_search_view.sql` (`WITH (security_invoker = true)`, `SELECT` granted to `anon`, `authenticated`, `service_role`). Pre-resolves per-lifter Omnisearch metadata for `public.owlcms_lifters`:
- `membership_federation_code`: `COALESCE(federation_registry.short_code, active federation_localizations.acronym)` for the lifter's `membership_federation_id` (with issuing-federation fallback from `owlcms_meets`), resolving regional/provincial bodies whose `short_code` is `NULL` (e.g., Fédération d'haltérophilie du Québec -> `'FHQ'`).
- `recent_club` & `all_clubs`: Chronologically ordered (`owlcms_meets.start_date DESC NULLS LAST, r.result_id DESC`) competition club names resolved across `raw_payload->>'club'`, non-delegation `owlcms_meet_teams.team_name`, and `owlcms_lifters.club_name`.
- `country_code`: Canonical 3-letter International Olympic Committee (IOC) country code resolved across `owlcms_lifters.country_code`, latest `owlcms_meet_results.country_code`, and issuing federation `country_code` with zero `'USA'` fallback.

### `issue_ticket_events`

Append-only status and audit timeline table supporting reporter tracking timelines and future General Data Protection Regulation (GDPR) compliance logging. Enforces `chk_issue_ticket_events_internal_never_public` (`event_type <> 'internal_note_added' OR is_public = false`).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **PK**, DEFAULT `gen_random_uuid()` | Universally Unique Identifier (UUID) primary key |
| `ticket_id` | `uuid` | NOT NULL, **FK** → `public.issue_tickets(id) ON DELETE CASCADE` | Parent ticket reference |
| `event_type` | `text` | NOT NULL, CHECK `IN ('submitted', 'status_changed', 'resolution_posted', 'annotation_published', 'annotation_removed', 'internal_note_added')` | Event classification |
| `from_status` | `text` | CHECK `IS NULL OR IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')` | Prior ticket status |
| `to_status` | `text` | CHECK `IS NULL OR IN ('open', 'under_review', 'needs_info', 'resolved', 'verified_no_change')` | New ticket status |
| `public_message` | `text` | | Message shown in reporter timeline when `is_public = true` |
| `is_public` | `boolean` | NOT NULL, DEFAULT `false` | Whether the event is visible to the reporter |
| `actor_user_id` | `uuid` | **FK** → `auth.users(id) ON DELETE SET NULL` | Acting user identifier |
| `actor_role` | `text` | | Role snapshot of the actor |
| `created_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Event timestamp |

### `public_record_annotations`

Administrator-controlled public notices and `"Under Review"` indicators dynamically overlaid on Athlete and Meet pages without triggering static shard rebuilds. Enforces `chk_public_record_annotations_parent_tuple` (all three `parent_*` columns either null or populated together) and maintains `updated_at` via `trigger_update_public_record_annotations_updated_at` calling `public.update_updated_at_column()`.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `uuid` | **PK**, DEFAULT `gen_random_uuid()` | Universally Unique Identifier (UUID) primary key |
| `ticket_id` | `uuid` | **FK** → `public.issue_tickets(id) ON DELETE SET NULL` | Optional originating ticket reference |
| `data_source` | `text` | NOT NULL, CHECK `~ '^[a-z0-9_-]{2,32}$'` | Lowercase source slug of the annotated entity |
| `entity_type` | `text` | NOT NULL, CHECK `IN ('athlete', 'meet', 'competition_result')` | Annotated entity type |
| `entity_id` | `text` | NOT NULL, CHECK `btrim(entity_id) <> ''` | Canonical identifier of the annotated athlete, meet, or competition result |
| `parent_data_source` | `text` | CHECK `IS NULL OR ~ '^[a-z0-9_-]{2,32}$'` | Optional parent page source slug (for example, meet source for single-query large meet lookups) |
| `parent_entity_type` | `text` | CHECK `IS NULL OR IN ('athlete', 'meet')` | Optional parent page entity type |
| `parent_entity_id` | `text` | CHECK `IS NULL OR btrim(parent_entity_id) <> ''` | Optional parent page canonical entity identifier |
| `annotation_type` | `text` | NOT NULL, CHECK `IN ('under_review', 'result_omitted', 'result_corrected', 'notice')` | Notice classification |
| `display_scope` | `text` | NOT NULL, DEFAULT `'inline'`, CHECK `IN ('inline', 'page_banner')` | Placement scope on target pages |
| `public_message` | `text` | NOT NULL, CHECK `btrim(public_message) <> ''` | Plain-language notice displayed to visitors |
| `is_active` | `boolean` | NOT NULL, DEFAULT `true` | Controls public visibility |
| `created_by_user_id` | `uuid` | **FK** → `auth.users(id) ON DELETE SET NULL` | Administrator who published the annotation |
| `created_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Creation timestamp |
| `updated_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Auto-maintained update timestamp |
| `deactivated_at` | `timestamptz` | | Timestamp when the annotation was deactivated |

---

## Event-Driven Admin Script Queue

### `admin_script_runs`

Universal allowlisted queue and audit log for Admin User Interface (UI) backend script executions triggered from Vercel serverless routes and executed by `scripts/production/owlcms-event-daemon.js` via PostgreSQL `LISTEN admin_script_run_event`. Defined in `migrations/create_admin_script_runs_table.sql`. Row-Level Security (RLS) restricts access strictly to `service_role` and authenticated administrators via `public.is_admin(auth.uid())`.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `bigint` | **PK**, GENERATED ALWAYS AS IDENTITY | Run identifier |
| `created_at` | `timestamptz` | NOT NULL, DEFAULT `now()` | Enqueue timestamp |
| `started_at` | `timestamptz` | | Timestamp when the daemon claimed the run |
| `completed_at` | `timestamptz` | | Completion timestamp |
| `duration_ms` | `integer` | | Wall-clock execution duration in milliseconds |
| `triggered_by` | `text` | | Administrator email or Universally Unique Identifier (UUID) |
| `script_key` | `text` | NOT NULL, CHECK `~ '^[a-z0-9_-]{2,64}$'` | Allowlisted script key (`audit_meet_differentials`, `unified_scraper`, `verify_homonym_splits`, `execute_homonym_splits`, `consolidate_duplicate_profiles`, `scan_usaw_name_changes`, `iwf_scraper`) |
| `args_json` | `jsonb` | NOT NULL, DEFAULT `'[]'::jsonb`, CHECK `jsonb_typeof(args_json) = 'array'` | Command-Line Interface (CLI) argument array validated against the script allowlist |
| `command_preview` | `text` | | Human-readable command string |
| `status` | `text` | NOT NULL, DEFAULT `'QUEUED'`, CHECK `IN ('QUEUED', 'RUNNING', 'SUCCESS', 'FAILED')` | Run lifecycle state |
| `exit_code` | `integer` | | Child process exit code |
| `summary_json` | `jsonb` | | Parsed structured summary JavaScript Object Notation Binary (JSONB) emitted by the script |
| `console_logs` | `text` | | Live-flushed standard output and standard error log archive |
| `error_message` | `text` | | Failure or timeout summary when `status = 'FAILED'` |
