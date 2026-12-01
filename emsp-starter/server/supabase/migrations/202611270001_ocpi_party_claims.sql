-- One trusted peer per OCPI party, enforced by the database. Forward-only and additive;
-- service role only (row level security on, nothing granted to anon or authenticated).
--
-- Until now two peers claiming one CPO party were kept apart by a read before the write
-- and a second read after it, with a back-out when the second read saw the other claim.
-- If the back-out itself failed, both peers stayed registered for the party. Now every
-- write that makes a peer a claimant also takes the party in emsp_ocpi_party_claims,
-- whose primary key is the party: the second claimant gets a unique violation (23505)
-- in the same statement and nothing of its write is kept.
--
-- A registered peer claims:
--   a direct CPO: every party in its credentials roles;
--   a roaming hub (a HUB role): its HUB role's party and the parties the operator
--   trusts behind it (hub_parties with status 'trusted'); never an offered one.
-- A peer that is not registered claims nothing. Same rule as lib/ocpi/parties.ts
-- (claimedParties).
begin;

create table public.emsp_ocpi_party_claims (
  country_code text not null,
  party_id text not null,
  peer_id uuid not null references public.emsp_ocpi_peers (id) on delete cascade,
  claimed_at timestamptz not null default now(),
  -- The unique claim: a party belongs to one peer.
  primary key (country_code, party_id)
);

create index emsp_ocpi_party_claims_peer_idx on public.emsp_ocpi_party_claims (peer_id);

alter table public.emsp_ocpi_party_claims enable row level security;
revoke all on table public.emsp_ocpi_party_claims from public, anon, authenticated, service_role;
grant select, insert, update, delete on table public.emsp_ocpi_party_claims to service_role;

-- The parties a peer row claims (upper case, as the app compares them).
create function public.emsp_ocpi_peer_wanted_claims(p public.emsp_ocpi_peers)
returns table (country_code text, party_id text)
language sql
stable
security invoker
set search_path = ''
as $$
  select distinct r.cc, r.pid from (
    select upper(x ->> 'country_code') as cc, upper(x ->> 'party_id') as pid
    from jsonb_array_elements(p.roles) as x
    where p.status = 'registered'
      and (not coalesce(p.roles @> '[{"role": "HUB"}]'::jsonb, false) or x ->> 'role' = 'HUB')
    union all
    select upper(h ->> 'countryCode'), upper(h ->> 'partyId')
    from jsonb_array_elements(p.hub_parties) as h
    where p.status = 'registered'
      and coalesce(p.roles @> '[{"role": "HUB"}]'::jsonb, false)
      and h ->> 'status' = 'trusted'
  ) as r
  where r.cc is not null and r.pid is not null;
$$;
revoke execute on function public.emsp_ocpi_peer_wanted_claims(public.emsp_ocpi_peers) from public, anon, authenticated;
-- The trigger runs as the writing role (the service role) and calls it.
grant execute on function public.emsp_ocpi_peer_wanted_claims(public.emsp_ocpi_peers) to service_role;

-- Brings the peer's claims in line with its row. Runs in the statement that changes the
-- row, so the claim and the write stand or fall together. A party the peer already holds
-- is kept as it is; one it no longer has is released. A party another peer holds raises
-- 23505 and the whole statement, the peer's write included, is rolled back. Two peers
-- claiming at once: the second insert waits for the first transaction, then sees its row.
create function public.emsp_ocpi_peer_claims() returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  delete from public.emsp_ocpi_party_claims as c
  where c.peer_id = new.id
    and not exists (
      select 1 from public.emsp_ocpi_peer_wanted_claims(new) as w
      where w.country_code = c.country_code and w.party_id = c.party_id
    );
  insert into public.emsp_ocpi_party_claims (country_code, party_id, peer_id)
  select w.country_code, w.party_id, new.id
  from public.emsp_ocpi_peer_wanted_claims(new) as w
  on conflict (country_code, party_id) do nothing;
  if exists (
    select 1
    from public.emsp_ocpi_peer_wanted_claims(new) as w
    join public.emsp_ocpi_party_claims as c
      on c.country_code = w.country_code and c.party_id = w.party_id
    where c.peer_id <> new.id
  ) then
    raise exception 'party already claimed by another peer'
      using errcode = '23505', constraint = 'emsp_ocpi_party_claims_pkey';
  end if;
  return null;
end;
$$;
revoke execute on function public.emsp_ocpi_peer_claims() from public, anon, authenticated;

create trigger emsp_ocpi_peers_claims
  after insert or update of status, roles, hub_parties on public.emsp_ocpi_peers
  for each row execute function public.emsp_ocpi_peer_claims();

-- Peers already registered. A party two of them hold today (it cannot be resolved
-- here) goes to the earliest registered one; a change to the other peer's roles, status
-- or party list that still holds that party is refused until the operator settles it
-- (unregistering the peer, or dropping the party, is not refused).
insert into public.emsp_ocpi_party_claims (country_code, party_id, peer_id)
select distinct on (w.country_code, w.party_id) w.country_code, w.party_id, p.id
from public.emsp_ocpi_peers as p, public.emsp_ocpi_peer_wanted_claims(p) as w
where p.status = 'registered'
order by w.country_code, w.party_id, p.registered_at nulls last, p.created_at;

commit;
