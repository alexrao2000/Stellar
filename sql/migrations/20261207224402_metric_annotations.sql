begin;

create table public.metric_annotations (
    owner_id text not null,
    id uuid not null,
    metric text not null check (metric ~ '^(overview|weight|wake|task-[0-9a-z]{1,32})$'),
    start_day date not null,
    end_day date not null,
    note text not null check (char_length(btrim(note)) between 1 and 600),
    version uuid not null default gen_random_uuid(),
    primary key (owner_id, id),
    check (start_day <= end_day)
);
create index metric_annotations_by_metric
    on public.metric_annotations (owner_id, metric, start_day desc, id);
alter table public.metric_annotations enable row level security;
revoke all on public.metric_annotations from public, anon, authenticated;
grant select, insert, update, delete on public.metric_annotations to service_role;

commit;
notify pgrst, 'reload schema';
