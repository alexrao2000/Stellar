-- Shared revisions use the existing private broadcast path. No chat content
-- or calendar details are published, and only the server can read threads.
begin;
create table public.stellar_shared_changes (
    scope text primary key check (scope in ('calendar','planning','chat')),
    version bigint not null default 0
);
insert into public.stellar_shared_changes(scope) values ('calendar'),('planning'),('chat');
alter table public.stellar_shared_changes enable row level security;
revoke all on public.stellar_shared_changes from public, anon, authenticated, service_role;
grant select (scope,version) on public.stellar_shared_changes to service_role;
create view public.stellar_sync_versions with (security_invoker=true) as
    select scope,version from public.stellar_changes
    union all select scope,version from public.stellar_shared_changes;
revoke all on public.stellar_sync_versions from public, anon, authenticated, service_role;
grant select (scope,version) on public.stellar_sync_versions to service_role;

create trigger stellar_shared_broadcast after update on public.stellar_shared_changes
    for each row when (old.version is distinct from new.version)
    execute function public.stellar_broadcast_revision();

create function public.stellar_calendar_revision() returns trigger
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
    update public.stellar_shared_changes set version = version + 1
    where scope = case when TG_TABLE_NAME = 'task_planning_rules' then 'planning' else 'calendar' end;
    return null;
end
$$;
revoke all on function public.stellar_calendar_revision() from public, anon, authenticated, service_role;
create trigger stellar_calendar_revision after insert or update or delete on public.calendar_events
    for each statement execute function public.stellar_calendar_revision();
create trigger stellar_planning_revision after insert or update or delete on public.task_planning_rules
    for each statement execute function public.stellar_calendar_revision();
create trigger stellar_connections_revision after insert or delete or update of selected_ids, mode, write_calendar_id
    on public.calendar_connections for each statement execute function public.stellar_calendar_revision();

-- Provider writes happen outside Postgres, so the app signals their completion.
create function public.stellar_external_calendar_changed() returns void
language sql security definer set search_path = pg_catalog, public as $$
    update public.stellar_shared_changes set version = version + 1 where scope = 'calendar'
$$;
revoke all on function public.stellar_external_calendar_changed() from public, anon, authenticated;
grant execute on function public.stellar_external_calendar_changed() to service_role;

create table public.stellar_chat_threads (
    owner_id uuid not null references auth.users(id) on delete cascade,
    id uuid not null,
    version bigint not null,
    body jsonb not null check (jsonb_typeof(body) = 'object' and body->>'id' = id::text
        and octet_length(body::text) <= 2097152),
    primary key (owner_id,id)
);
create index stellar_chat_threads_cursor on public.stellar_chat_threads(owner_id,version);
alter table public.stellar_chat_threads enable row level security;
revoke all on public.stellar_chat_threads from public, anon, authenticated, service_role;

create function public.stellar_read_threads(p_owner uuid, p_since bigint)
returns table(version text, body jsonb)
language sql stable security definer set search_path = pg_catalog, public as $$
    select t.version::text, t.body from public.stellar_chat_threads t
    where t.owner_id = p_owner and t.version > p_since
    order by t.version limit 25
$$;
revoke all on function public.stellar_read_threads(uuid,bigint) from public, anon, authenticated;
grant execute on function public.stellar_read_threads(uuid,bigint) to service_role;

create function public.stellar_save_thread(p_owner uuid, p_id uuid, p_expected bigint, p_body jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public as $$
declare
    current_row public.stellar_chat_threads%rowtype;
    next_version bigint;
begin
    -- Serialize writes before reading the current version so a stale device
    -- cannot overwrite a newer plan or reserve the same step twice.
    perform 1 from public.stellar_shared_changes where scope = 'chat' for update;
    select * into current_row from public.stellar_chat_threads where owner_id = p_owner and id = p_id;
    if current_row.body = p_body then
        return jsonb_build_object('version',current_row.version::text);
    end if;
    if coalesce(current_row.version,0) <> p_expected then
        return jsonb_build_object('conflict',true,'version',current_row.version::text,'body',current_row.body);
    end if;
    update public.stellar_shared_changes set version = version + 1 where scope = 'chat'
        returning version into next_version;
    insert into public.stellar_chat_threads(owner_id,id,version,body)
        values (p_owner,p_id,next_version,p_body)
        on conflict (owner_id,id) do update set version = excluded.version, body = excluded.body;
    return jsonb_build_object('version',next_version::text);
end
$$;
revoke all on function public.stellar_save_thread(uuid,uuid,bigint,jsonb) from public, anon, authenticated;
grant execute on function public.stellar_save_thread(uuid,uuid,bigint,jsonb) to service_role;
commit;
notify pgrst, 'reload schema';
