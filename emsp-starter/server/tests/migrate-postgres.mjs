// The migration runner (scripts/migrate.mjs) on a real Postgres, through its real
// entry, `npm run db:migrate`. The unit tests run applyPending on PGlite only. CI runs
// this after the unit tests, against the server job's throwaway Postgres service:
//
//   SUPABASE_DB_URL=postgres://postgres:postgres@localhost:5432/emsp_migrate_ci \
//     node tests/migrate-postgres.mjs
//
// 1. On a fresh database, `npm run db:migrate` applies every shipped migration (exit 0)
//    and the ledger holds one row per file.
// 2. Run again, it applies nothing (exit 0) and the ledger is unchanged.
// 3. On another fresh database, the same entry run on a copy of the migrations plus a
//    file with a `commit;` mid-file (tests/support/migrate-folder.mjs) exits non-zero
//    with `transaction control in file`, and the database is as before the run.
//
// SUPABASE_DB_URL names the database for cases 1 and 2; this script creates it, and
// `<name>_txn` for case 3, with the Supabase stub the party-claims race test uses, and
// drops both at the end. It refuses a host other than localhost and a database that
// already exists. The runner requires TLS (ssl: "require"); a server without it (the
// CI service container) gets a self-signed certificate for the run, and its settings
// are reset and the certificate and key files removed at the end. That needs a superuser, as the CI service's postgres user is.
//
// It prints database names and runner output only, never the connection string.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { listMigrations, MIGRATIONS_DIRECTORY } from "../scripts/migrate.mjs";
import { SUPABASE_STUB } from "./support/supabase-stub.mjs";

const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url));
const FOLDER_RUNNER = fileURLToPath(
  new URL("./support/migrate-folder.mjs", import.meta.url),
);
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
const DATABASE_NAME = /^[a-z_][a-z0-9_]{0,50}$/;
// Sorts after every shipped migration, so the runner reads all of them before it.
const BAD_FILE = "299912310001_ci_commit_mid_file.sql";
const BAD_SQL = `begin;
create table public.ci_before_commit (id int);
commit;
create table public.ci_after_commit (id int);
commit;
`;
const CERT_FILE = "emsp_ci_server.crt";
const KEY_FILE = "emsp_ci_server.key";
const quiet = { onnotice: () => {} };

function target() {
  let url;
  try {
    url = new URL(process.env.SUPABASE_DB_URL ?? "");
  } catch {
    throw new Error(
      "Set SUPABASE_DB_URL to a database on a local throwaway Postgres.",
    );
  }
  if (!LOCAL_HOSTS.includes(url.hostname))
    throw new Error("SUPABASE_DB_URL must point at localhost.");
  const name = url.pathname.slice(1);
  if (!DATABASE_NAME.test(name) || name === "postgres")
    throw new Error(
      "SUPABASE_DB_URL needs a database name of its own (a-z, 0-9, _).",
    );
  const on = (db) => {
    const u = new URL(url);
    u.pathname = `/${db}`;
    return u.toString();
  };
  return { name, on };
}

/**
 * Writes `pem` to `path` on the server, one row per line (COPY text keeps them as is),
 * readable by the server's user only: Postgres refuses a key file others can read, and
 * COPY ... TO a file would leave it 0644.
 */
async function writeServerFile(admin, path, pem) {
  const lines = pem.trimEnd().split("\n");
  assert.ok(
    lines.every((l) => /^[A-Za-z0-9+/= -]*$/.test(l)),
    "unexpected PEM text",
  );
  assert.match(path, /^\/[A-Za-z0-9/._-]+$/, "unexpected server path");
  const array = lines.map((l) => `'${l}'`).join(",");
  await admin.unsafe(
    `copy (select l from unnest(array[${array}]::text[]) with ordinality as t(l, n) order by n) to program 'umask 077 && cat > ${path}'`,
  );
}

/**
 * Turns TLS on if the server has it off: a self-signed certificate written to the data
 * directory, `ssl = on` by alter system, then a reload. Returns the data directory
 * when it did (resetTls undoes it), or null when TLS was already on. A failure part
 * way undoes what it had done.
 */
async function ensureTls(admin) {
  const [{ ssl }] = await admin`select current_setting('ssl') as ssl`;
  if (ssl === "on") return null;
  const [{ data }] =
    await admin`select current_setting('data_directory') as data`;
  try {
    await installTls(admin, data);
  } catch (error) {
    await resetTls(admin, data).catch(() => {});
    throw error;
  }
  return data;
}

async function installTls(admin, data) {
  const dir = await mkdtemp(join(tmpdir(), "emsp-ci-tls-"));
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-keyout",
        join(dir, "key.pem"),
        "-out",
        join(dir, "cert.pem"),
      ],
      { stdio: "ignore" },
    );
    await writeServerFile(
      admin,
      `${data}/${CERT_FILE}`,
      await readFile(join(dir, "cert.pem"), "utf8"),
    );
    await writeServerFile(
      admin,
      `${data}/${KEY_FILE}`,
      await readFile(join(dir, "key.pem"), "utf8"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await admin.unsafe(`alter system set ssl_cert_file = '${CERT_FILE}'`);
  await admin.unsafe(`alter system set ssl_key_file = '${KEY_FILE}'`);
  await admin.unsafe(`alter system set ssl = on`);
  await admin`select pg_reload_conf()`;
}

/** Resets the TLS settings, then removes the certificate and key from the data directory. */
async function resetTls(admin, data) {
  assert.match(data, /^\/[A-Za-z0-9/._-]+$/, "unexpected server path");
  const steps = [
    () => admin.unsafe(`alter system reset ssl`),
    () => admin.unsafe(`alter system reset ssl_cert_file`),
    () => admin.unsafe(`alter system reset ssl_key_file`),
    () => admin`select pg_reload_conf()`,
    () =>
      admin.unsafe(
        `copy (select 1) to program 'rm -f ${data}/${CERT_FILE} ${data}/${KEY_FILE}'`,
      ),
  ];
  // Every step runs, so one failure does not leave the later ones undone.
  let failure;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

/** Waits until a TLS connection to `url` works (the reload applies asynchronously). */
async function waitForTls(url) {
  for (let i = 0; ; i++) {
    const sql = postgres(url, {
      ssl: "require",
      max: 1,
      connect_timeout: 5,
      ...quiet,
    });
    try {
      const [{ tls }] =
        await sql`select ssl as tls from pg_stat_ssl where pid = pg_backend_pid()`;
      if (tls) return;
    } catch (error) {
      if (i >= 50) throw error;
    } finally {
      await sql.end({ timeout: 5 }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function createWithStub(admin, url, db, onCreated) {
  await admin.unsafe(`create database ${db}`);
  onCreated();
  const sql = postgres(url, { max: 1, ...quiet });
  try {
    await sql.unsafe(SUPABASE_STUB);
  } finally {
    await sql.end();
  }
}

/** Runs a command in the server folder with SUPABASE_DB_URL = `url`; prints its output. */
function run(label, command, args, url) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: SERVER_DIR,
    env: { ...process.env, SUPABASE_DB_URL: url },
    encoding: "utf8",
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  console.log(
    `  ${label}: exit ${result.status} in ${Date.now() - started} ms`,
  );
  for (const line of output.trim().split("\n")) console.log(`    | ${line}`);
  return { status: result.status, output };
}

/** The ledger rows, or null when there is no ledger table. */
async function ledger(sql) {
  const [{ exists }] =
    await sql`select to_regclass('public.emsp_schema_migrations') is not null as exists`;
  if (!exists) return null;
  return (
    await sql`select filename, applied_at::text as applied_at
              from public.emsp_schema_migrations order by filename`
  ).map((r) => ({ ...r }));
}

/** Every relation and function outside the system schemas, by name. */
async function schemaObjects(sql) {
  const relations = await sql`
    select n.nspname || '.' || c.relname || ' (' || c.relkind::text || ')' as o
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
      and n.nspname not like 'pg_toast%' order by 1`;
  const functions = await sql`
    select p.oid::regprocedure::text as o from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema') order by 1`;
  return [...relations, ...functions].map((r) => r.o);
}

async function withDb(url, fn) {
  const sql = postgres(url, { max: 1, ...quiet });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

async function check() {
  const { name, on } = target();
  const txnDb = `${name}_txn`;
  const shipped = await listMigrations(MIGRATIONS_DIRECTORY);
  const admin = postgres(on("postgres"), { max: 1, ...quiet });
  let tlsData = null;
  const created = [];
  const fixture = await mkdtemp(join(tmpdir(), "emsp-ci-migrations-"));
  try {
    tlsData = await ensureTls(admin);
    console.log(
      tlsData
        ? "TLS: turned on for this run (self-signed)."
        : "TLS: already on.",
    );
    await waitForTls(on("postgres"));
    for (const db of [name, txnDb]) {
      // Listed as soon as it exists, so a failing stub still gets it dropped.
      await createWithStub(admin, on(db), db, () => created.push(db));
    }

    console.log(`Case 1: npm run db:migrate on the fresh database ${name}`);
    const first = run("db:migrate", "npm", ["run", "db:migrate"], on(name));
    assert.equal(first.status, 0, "db:migrate on a fresh database failed");
    const applied = await withDb(on(name), ledger);
    assert.deepEqual(
      applied?.map((r) => r.filename),
      shipped,
    );
    console.log(
      `  ledger: ${applied.length} rows, ${shipped.length} migration files`,
    );

    console.log("Case 2: npm run db:migrate again");
    const second = run("db:migrate", "npm", ["run", "db:migrate"], on(name));
    assert.equal(second.status, 0, "the second db:migrate failed");
    assert.match(second.output, /Schema is current\. No changes applied\./);
    assert.deepEqual(await withDb(on(name), ledger), applied, "ledger changed");
    console.log("  ledger unchanged");

    console.log(`Case 3: a commit; mid-file, on the fresh database ${txnDb}`);
    for (const file of shipped)
      await copyFile(new URL(file, MIGRATIONS_DIRECTORY), join(fixture, file));
    await writeFile(join(fixture, BAD_FILE), BAD_SQL);
    const before = await withDb(on(txnDb), async (sql) => ({
      ledger: await ledger(sql),
      objects: await schemaObjects(sql),
    }));
    const third = run(
      "db:migrate on the fixture folder",
      process.execPath,
      [FOLDER_RUNNER, fixture],
      on(txnDb),
    );
    assert.notEqual(third.status, 0, "the runner accepted a commit; mid-file");
    assert.ok(
      third.output.includes(
        `Migration failed in ${BAD_FILE}: transaction control in file`,
      ),
      "the runner did not name the file and the transaction control",
    );
    const after = await withDb(on(txnDb), async (sql) => ({
      ledger: await ledger(sql),
      objects: await schemaObjects(sql),
    }));
    assert.deepEqual(after, before, "the refused run changed the database");
    console.log(
      `  nothing applied: ledger ${after.ledger === null ? "absent" : `${after.ledger.length} rows`} before and after, ${after.objects.length} schema objects unchanged`,
    );
  } finally {
    await rm(fixture, { recursive: true, force: true });
    for (const db of created)
      await admin
        .unsafe(`drop database if exists ${db} with (force)`)
        .catch(() => {});
    if (tlsData) await resetTls(admin, tlsData).catch(() => {});
    await admin.end({ timeout: 5 }).catch(() => {});
  }
}

try {
  await check();
  console.log("Migration runner on Postgres: all three cases passed.");
} catch (error) {
  // Assertion messages and Postgres error codes only: no connection string.
  console.error(
    `Migration runner on Postgres: FAILED. ${error?.message ?? error}${error?.code ? ` (${error.code})` : ""}`,
  );
  process.exitCode = 1;
}
