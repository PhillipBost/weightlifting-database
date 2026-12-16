-- International Weightlifting Federation (IWF) archive. Apply after the sortable date migration.
begin;

create table public.iwf_result_source_snapshots (
    id bigint generated always as identity primary key,
    db_meet_id bigint not null references public.iwf_meets(db_meet_id) on delete cascade,
    iwf_event_id text not null,
    source_type text not null check (source_type in ('results', 'results_book')),
    source_url text not null,
    publication_title text,
    published_at timestamptz,
    source_version text,
    results_hash text not null check (results_hash ~ '^[0-9a-f]{64}$'),
    hash_version integer not null,
    imported_at timestamptz not null default now()
);
create index iwf_snapshot_latest on public.iwf_result_source_snapshots
    (db_meet_id, source_type, imported_at desc, id desc);
alter table public.iwf_result_source_snapshots enable row level security;
revoke all on public.iwf_result_source_snapshots from public, anon, authenticated;
grant select, insert on public.iwf_result_source_snapshots to service_role;
grant usage on sequence public.iwf_result_source_snapshots_id_seq to service_role;

-- A signed nonzero attempt counts even if every lift failed. Zero-filled entries do not.
create view public.iwf_archive_coverage with (security_invoker = true) as
select m.db_meet_id, nullif(btrim(m.iwf_meet_id), '') as iwf_event_id,
       m.meet as competition_name, m.date_iso as competition_date,
       case when m.url ~ '^https://iwf[.]sport/' then m.url
            when btrim(m.iwf_meet_id) ~ '^[0-9]+$' and m.date_iso is not null then
                'https://iwf.sport/results/results-by-events/' ||
                case when m.date_iso >= date '2026-08-01' then ''
                     when m.date_iso >= date '2025-07-01' then 'results-by-events-2025-2026/'
                     when m.date_iso >= date '2018-11-01' then 'results-by-events-2018-2025/'
                     else 'results-by-events-upto2018/' end ||
                '?event_id=' || btrim(m.iwf_meet_id)
       end as source_url,
       exists (
           select 1 from public.iwf_meet_results r
           where r.db_meet_id = m.db_meet_id and exists (
               select 1 from unnest(array[
                   r.snatch_lift_1::text, r.snatch_lift_2::text, r.snatch_lift_3::text,
                   r.cj_lift_1::text, r.cj_lift_2::text, r.cj_lift_3::text,
                   r.best_snatch::text, r.best_cj::text, r.total::text
               ]) as lifts(lift)
               where btrim(lift) ~ '^[+-]?0*[1-9][0-9]*([.][0-9]+)?$'
           )
       ) as has_results,
       s.results_hash, s.hash_version, s.source_url as baseline_url
from public.iwf_meets m
left join lateral (
    select results_hash, hash_version, source_url
    from public.iwf_result_source_snapshots
    where db_meet_id = m.db_meet_id and iwf_event_id = btrim(m.iwf_meet_id)
      and source_type = 'results'
    order by imported_at desc, id desc limit 1
) s on true;

revoke all on public.iwf_archive_coverage from public, anon, authenticated;
grant select on public.iwf_archive_coverage to service_role;

create function public.get_latest_imported_iwf_competition()
returns jsonb language sql stable security invoker set search_path = '' as $$
    select jsonb_build_object(
        'competition_name', competition_name, 'competition_date', competition_date,
        'db_meet_id', db_meet_id, 'iwf_event_id', iwf_event_id, 'source_url', source_url
    )
    from public.iwf_archive_coverage
    where has_results and competition_date <= (now() at time zone 'America/New_York')::date
    order by competition_date desc, db_meet_id desc limit 1
$$;
revoke all on function public.get_latest_imported_iwf_competition() from public, anon, authenticated;
grant execute on function public.get_latest_imported_iwf_competition() to service_role;
commit;
