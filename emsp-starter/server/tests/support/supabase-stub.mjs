// What a plain Postgres lacks of a Supabase database for the migrations to apply: the
// Data API roles they grant to (anon, authenticated, service_role) and an auth schema
// with users and uid(). For a throwaway database only (the real-Postgres tests:
// tests/ocpi-party-claims-postgres.test.ts and tests/migrate-postgres.mjs).
// Supabase's roles are cluster-wide, so they are created only when missing.
export const SUPABASE_STUB = `
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema if not exists auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public to anon, authenticated, service_role;
grant usage on schema auth to authenticated, service_role;
grant execute on function auth.uid() to authenticated, service_role;
`;
