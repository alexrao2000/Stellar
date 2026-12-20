-- Temporary, read-only capabilities let the browser receive revision events
-- without exposing an application session token or database credential.
begin;

create table if not exists public.stellar_realtime_tickets (
    topic text primary key check (topic ~ '^stellar-sync:[A-Za-z0-9_-]{43}$'),
    owner_id uuid not null references auth.users(id) on delete cascade,
    expires_at timestamptz not null default (now() + interval '15 minutes')
);
create index if not exists stellar_realtime_tickets_expiry
    on public.stellar_realtime_tickets (expires_at);
alter table public.stellar_realtime_tickets enable row level security;
revoke all on public.stellar_realtime_tickets from public, anon, authenticated, service_role;

create function public.stellar_issue_realtime_ticket(p_topic text, p_owner uuid)
returns void
language plpgsql security definer set search_path = pg_catalog, public
as $$
begin
    delete from public.stellar_realtime_tickets where expires_at <= now();
    insert into public.stellar_realtime_tickets(topic, owner_id)
        values (p_topic, p_owner);
end
$$;
revoke all on function public.stellar_issue_realtime_ticket(text, uuid) from public, anon, authenticated;
grant execute on function public.stellar_issue_realtime_ticket(text, uuid) to service_role;

create function public.stellar_realtime_ticket_active()
returns boolean
language sql stable security definer set search_path = pg_catalog, public
as $$
    select exists (
        select 1 from public.stellar_realtime_tickets
        where topic = (select realtime.topic()) and expires_at > now()
    )
$$;
revoke all on function public.stellar_realtime_ticket_active() from public;
grant execute on function public.stellar_realtime_ticket_active() to anon, authenticated;

create policy stellar_revision_ticket_read on realtime.messages
    for select to anon, authenticated
    using (
        extension = 'broadcast'
        and topic = (select realtime.topic())
        and (select public.stellar_realtime_ticket_active())
    );

create function public.stellar_broadcast_revision()
returns trigger
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
    recipient record;
begin
    for recipient in
        select topic from public.stellar_realtime_tickets where expires_at > now()
    loop
        begin
            perform realtime.send(
                jsonb_build_object('scope', new.scope, 'version', new.version::text),
                'revision', recipient.topic, true
            );
        exception when others then
            -- An unavailable notification service must not prevent saving tasks.
            raise warning 'Stellar revision broadcast failed';
        end;
    end loop;
    return new;
end
$$;
revoke all on function public.stellar_broadcast_revision() from public, anon, authenticated;

create trigger stellar_revision_broadcast
    after update on public.stellar_changes for each row
    when (old.version is distinct from new.version)
    execute function public.stellar_broadcast_revision();

commit;
notify pgrst, 'reload schema';
