begin;

-- Module switches: which optional features an operator has turned on (see
-- docs/modules.md). A switch hides screens and stops jobs; it is never a permission:
-- the Ivora API key's scopes and the kit's staff roles still decide who may do what.
-- Additive: one new table and one new function; nothing existing changes.
--
-- 10-30 rule: RLS on, no privileges for anon or authenticated, no Data API grant. The
-- server reads the table with the service role, and writes only through
-- cpo_set_module (service_role only), which checks the actor in the same statement.
-- `npm run check:migrations` (the shared tools/check-migrations) enforces this in CI.

create table if not exists public.cpo_operator_modules (
  operator_id uuid not null references public.cpo_operators(id) on delete cascade,
  module text not null check (module in
    ('network', 'host_payouts', 'fleet', 'roaming', 'status_emails',
     'remote_commands', 'firmware', 'promotions')),
  enabled boolean not null,
  -- Counts the changes of this row. A change names the revision it was based on, so
  -- two owners editing at once cannot silently overwrite each other.
  rev integer not null default 1 check (rev > 0),
  source text not null default 'owner' check (source in ('owner', 'upgrade')),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (operator_id, module)
);

alter table public.cpo_operator_modules enable row level security;
revoke all on public.cpo_operator_modules from public, anon, authenticated;
grant all on public.cpo_operator_modules to service_role;

-- Sets (p_enabled true or false) or clears (p_enabled null: back to the deployment's
-- default) one module's switch. Owners of the operator only. Locks the actor's staff
-- row (FOR SHARE) until the write commits, so a concurrent demotion waits for it or
-- is seen by it. p_expected_rev is the revision the page showed (0: no row), and a
-- different current revision means someone changed it in between. Returns the new
-- revision (0 after a clear).
create or replace function public.cpo_set_module(
  p_actor uuid, p_operator uuid, p_module text, p_enabled boolean, p_expected_rev integer
)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v_rev integer;
begin
  perform 1 from public.cpo_staff
    where operator_id = p_operator and user_id = p_actor and role = 'owner'
    for share;
  if not found then
    raise exception 'cpo_not_allowed' using errcode = 'P0001';
  end if;
  if p_module is null or p_module not in
    ('network', 'host_payouts', 'fleet', 'roaming', 'status_emails',
     'remote_commands', 'firmware', 'promotions') then
    raise exception 'cpo_invalid_module' using errcode = 'P0001';
  end if;
  select rev into v_rev from public.cpo_operator_modules
    where operator_id = p_operator and module = p_module
    for update;
  if coalesce(v_rev, 0) <> coalesce(p_expected_rev, -1) then
    raise exception 'cpo_stale' using errcode = 'P0001';
  end if;
  if p_enabled is null then
    delete from public.cpo_operator_modules
      where operator_id = p_operator and module = p_module;
    return 0;
  end if;
  insert into public.cpo_operator_modules
    (operator_id, module, enabled, rev, source, updated_by, updated_at)
  values (p_operator, p_module, p_enabled, 1, 'owner', p_actor, now())
  on conflict (operator_id, module) do update
    set enabled = excluded.enabled,
        rev = public.cpo_operator_modules.rev + 1,
        source = 'owner',
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    -- Two owners creating the row at the same moment: the second finds it there, and
    -- its "no row" revision no longer matches, so it is refused, not applied on top.
    where public.cpo_operator_modules.rev = coalesce(p_expected_rev, -1)
  returning rev into v_rev;
  if v_rev is null then
    raise exception 'cpo_stale' using errcode = 'P0001';
  end if;
  return v_rev;
end;
$$;
revoke execute on function public.cpo_set_module(uuid, uuid, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.cpo_set_module(uuid, uuid, text, boolean, integer) to service_role;

-- Upgrade seeding: what is always on today stays on. Every existing operator gets
-- Site hosts, Roaming, Station status emails and Remote commands on, marked as
-- coming from the upgrade. Fleet is not seeded (FLEET_MODULE keeps deciding), and
-- Host payouts and Firmware are never seeded: they are new, and they move money or
-- change chargers. A fresh database has no operator yet, so this inserts nothing.
insert into public.cpo_operator_modules (operator_id, module, enabled, source)
select o.id, m.module, true, 'upgrade'
from public.cpo_operators o
cross join (values ('network'), ('roaming'), ('status_emails'), ('remote_commands')) as m(module)
on conflict (operator_id, module) do nothing;

commit;
