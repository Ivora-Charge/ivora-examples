begin;

-- A module's notice ("Writes to Ivora" and "Limits") is acknowledged once per
-- operator, by an owner or a manager.
--
-- Turning Site hosts on in Settings, Modules needs the owner to tick that they read its
-- notice. Two ways of switching it on skip that box: 202611300001_modules.sql seeded it
-- on for every operator that existed at that upgrade, and MODULE_NETWORK=on. Until an
-- owner or manager of the operator acknowledges the notice, staff see it in a banner
-- and the kit writes no site key to Ivora. Turning it on with the tick box records the
-- acknowledgement too. Host users' access does not depend on it.
--
-- Additive: one new table and one new function; nothing existing changes. No row is
-- seeded: an operator seeded on by the upgrade has not acknowledged anything.
--
-- 10-30 rule: RLS on, no privileges for anon or authenticated, no Data API grant. The
-- server reads the table with the service role, and writes only through
-- cpo_acknowledge_module (service_role only), which checks the actor in the same
-- statement. `npm run check:migrations` enforces this in CI.

create table if not exists public.cpo_module_notices (
  operator_id uuid not null references public.cpo_operators(id) on delete cascade,
  -- The modules with a notice (lib/modules.ts, NOTICE_MODULES).
  module text not null check (module in ('network')),
  -- Who acknowledged it. Null once that login is deleted; the acknowledgement stays.
  acknowledged_by uuid references auth.users(id) on delete set null,
  acknowledged_at timestamptz not null default now(),
  primary key (operator_id, module)
);

alter table public.cpo_module_notices enable row level security;
revoke all on public.cpo_module_notices from public, anon, authenticated;
grant all on public.cpo_module_notices to service_role;

-- Records that p_actor, an owner or manager of p_operator, acknowledged p_module's
-- notice. Locks the actor's staff row (FOR SHARE) until the write commits, so a
-- concurrent demotion or removal waits for it or is seen by it. The first
-- acknowledgement is kept (who and when); a later one changes nothing. Returns when
-- the kept one was made.
create or replace function public.cpo_acknowledge_module(
  p_actor uuid, p_operator uuid, p_module text
)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  v_at timestamptz;
begin
  perform 1 from public.cpo_staff
    where operator_id = p_operator and user_id = p_actor
      and role in ('owner', 'manager')
    for share;
  if not found then
    raise exception 'cpo_not_allowed' using errcode = 'P0001';
  end if;
  if p_module is null or p_module not in ('network') then
    raise exception 'cpo_invalid_module' using errcode = 'P0001';
  end if;
  insert into public.cpo_module_notices (operator_id, module, acknowledged_by)
    values (p_operator, p_module, p_actor)
    on conflict (operator_id, module) do nothing;
  select acknowledged_at into v_at from public.cpo_module_notices
    where operator_id = p_operator and module = p_module;
  return v_at;
end;
$$;
revoke execute on function public.cpo_acknowledge_module(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.cpo_acknowledge_module(uuid, uuid, text) to service_role;

commit;
