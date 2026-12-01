// Applies supabase/migrations/*.sql in filename order, each once, recorded in
// public.emsp_schema_migrations. All pending files run in one transaction under an
// advisory lock, so a failure leaves the database unchanged and two runs cannot
// interleave. Waits are bounded: a run waits at most LOCK_WAIT_SECONDS for the lock
// (another build or db:migrate holding it) or for a table lock, and each statement in
// a migration file may run for at most STATEMENT_TIMEOUT_SECONDS (Postgres applies
// statement_timeout per statement, not per file); past either it stops, applying nothing.
//
// Usage: npm run db:migrate (reads SUPABASE_DB_URL from .env.local, else
// POSTGRES_URL_NON_POOLING, else POSTGRES_URL: the names the Supabase integration of
// the Vercel Marketplace sets).
// Without any of them, run the files in filename order in the Supabase SQL editor instead.
import { readFile, readdir } from "node:fs/promises";
import { pathToFileURL } from "node:url";

/** Migration files are named `<YYYYMMDDNNNN>_<name>.sql`. */
export const MIGRATION_NAME = /^\d{12}_[a-z0-9_]+\.sql$/;

/** The ledger follows the 10-30 rule too: RLS on, service role only. */
export const LEDGER_SQL = `
create table if not exists public.emsp_schema_migrations (
  filename text primary key,
  applied_at timestamptz not null default now()
);
alter table public.emsp_schema_migrations enable row level security;
revoke all on table public.emsp_schema_migrations from public, anon, authenticated;
grant select, insert on table public.emsp_schema_migrations to service_role;
`;

/** The connection string's names, the first one set wins. */
export const DB_URL_NAMES = [
  "SUPABASE_DB_URL",
  "POSTGRES_URL_NON_POOLING",
  "POSTGRES_URL",
];

// Parameters of a pooled connection string that are not Postgres settings. The driver
// would send them to the server as if they were.
const NOT_FOR_THE_SERVER = ["supa", "pgbouncer"];

/**
 * The connection string and the name it came from, or undefined. As in
 * lib/server/config.ts, an empty value or `demo` counts as unset.
 */
export function databaseUrl(env) {
  for (const name of DB_URL_NAMES) {
    let url = env[name]?.trim();
    if (!url || url.toLowerCase() === "demo") continue;
    // Cut as text: a password need not be URL-encoded the way `URL` would rewrite it.
    for (const parameter of NOT_FOR_THE_SERVER)
      url = url.replace(
        new RegExp(`([?&])${parameter}=[^&#]*(&|(?=#)|$)`, "g"),
        "$1",
      );
    return { name, url: url.replace(/[?&]+(?=#|$)/, "") };
  }
  return undefined;
}

export async function listMigrations(directory) {
  return (await readdir(directory))
    .filter((f) => MIGRATION_NAME.test(f))
    .sort();
}

// Whitespace, `--` line comments and `/* */` blocks: what may precede a file's first
// statement. Nested block comments (`/* a /* b */ c */`, which Postgres allows) are not
// parsed: the match ends at the first `*/`, so a `begin;` after such a header is left
// in place (inside the runner's transaction Postgres only warns about it).
const LEADING_COMMENTS = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?\*\/)*/;

// `begin;`, `begin transaction;`, `begin work;` and `start transaction;`, any case,
// with optional whitespace before the `;`. Not `begin isolation level ...;`.
const OPENING =
  /^(?:begin(?:\s+(?:transaction|work))?|start\s+transaction)\s*;\s*/i;
// `commit;`, `commit transaction;` and `commit work;`, the same way, as the last
// statement: it must start a statement (at the start, or after whitespace or `;`, so
// `drop table autocommit;` is not one). Matched against the code that precedes any
// trailing comments, with comments blanked, so it needs no trailing `\s*` and runs in
// linear time on long runs of whitespace.
const CLOSING = /(?<![^\s;])commit(?:\s+(?:transaction|work))?\s*;$/i;

const IDENTIFIER_CHARACTER = /[A-Za-z0-9_\u0080-\uffff]/;
const DOLLAR_TAG = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/;

// `sql` with everything that is not top-level code blanked to spaces (newlines and
// length kept, so offsets match): `--` comments, block comments (nested, as Postgres
// allows), the insides of '...' and E'...' strings, "..." identifiers and $tag$...$tag$
// bodies. The quotes and dollar delimiters stay. An unterminated one runs to the end.
export function maskNonCode(sql) {
  const out = [];
  const blank = (from, to) => {
    out.push(sql.slice(from, to).replace(/[^\n]/g, " "));
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      let end = sql.indexOf("\n", i);
      if (end < 0) end = sql.length;
      blank(i, end);
      i = end;
    } else if (c === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      while (j < sql.length && depth > 0) {
        if (sql[j] === "/" && sql[j + 1] === "*") (depth++, (j += 2));
        else if (sql[j] === "*" && sql[j + 1] === "/") (depth--, (j += 2));
        else j++;
      }
      blank(i, j);
      i = j;
    } else if (c === "'" || c === '"') {
      const escapes =
        c === "'" &&
        /[eE]/.test(sql[i - 1] ?? "") &&
        !IDENTIFIER_CHARACTER.test(sql[i - 2] ?? " ");
      let j = i + 1;
      while (j < sql.length) {
        if (escapes && sql[j] === "\\") j += 2;
        else if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j++;
      }
      j = Math.min(j, sql.length);
      out.push(c);
      blank(i + 1, j);
      if (j < sql.length) out.push(c);
      i = j + 1;
    } else if (c === "$" && !IDENTIFIER_CHARACTER.test(sql[i - 1] ?? " ")) {
      const tag = DOLLAR_TAG.exec(sql.slice(i, i + 130));
      if (!tag) {
        out.push(c);
        i++;
        continue;
      }
      const close = sql.indexOf(tag[0], i + tag[0].length);
      const end = close < 0 ? sql.length : close;
      out.push(tag[0]);
      blank(i + tag[0].length, end);
      if (close >= 0) out.push(tag[0]);
      i = close < 0 ? sql.length : close + tag[0].length;
    } else {
      out.push(c);
      i++;
    }
  }
  return out.join("");
}

/**
 * Files carry their own begin/commit for the SQL editor; the runner supplies one
 * transaction. Removes the first statement if it opens a transaction (after any header
 * comments, which stay) and a closing commit, also when only comments follow it, on its
 * line or later ones (those comments stay).
 */
export function stripTransaction(sql) {
  const header = LEADING_COMMENTS.exec(sql)[0];
  const text = (
    header + sql.slice(header.length).replace(OPENING, "")
  ).trimEnd();
  const masked = maskNonCode(text);
  const codeEnd = masked.trimEnd().length;
  const closing = CLOSING.exec(masked.slice(0, codeEnd));
  if (!closing) return text;
  const before = text.slice(0, closing.index).trimEnd();
  const comments = text.slice(codeEnd).trim();
  return comments ? `${before}${before ? "\n" : ""}${comments}` : before;
}

// Statements that end or open a transaction: commit, rollback and abort (any form),
// begin (not `begin atomic`), start transaction and prepare transaction.
const TRANSACTION_CONTROL =
  /^(?:commit|rollback|abort|begin(?!\s+atomic\b)|start\s+transaction|prepare\s+transaction)\b/i;
// `end`, `end transaction` and `end work` (Postgres runs them as commit), as a whole
// statement, optionally with `and [no] chain`.
const END =
  /^end(?:\s+(?:transaction|work))?(?:\s+and\s+(?:no\s+)?chain)?\s*$/i;
// A statement that opens a `begin atomic` function body, and one whose body is empty
// (`begin atomic end`), which needs no later `end`.
const BEGIN_ATOMIC = /\bbegin\s+atomic\b/i;
const EMPTY_ATOMIC = /\bbegin\s+atomic\s+end\s*$/i;

/**
 * True if a top-level statement of `sql` (outside comments, strings and dollar-quoted
 * bodies) is commit, rollback, abort, begin, start transaction, prepare transaction or
 * a bare end. `begin atomic` opens a function body, not a transaction: the next bare
 * `end` statement after it closes that body and is allowed.
 */
export function hasTransactionControl(sql) {
  let inAtomicBody = false;
  for (const raw of maskNonCode(sql).split(";")) {
    const statement = raw.trim();
    if (inAtomicBody && END.test(statement)) {
      inAtomicBody = false;
      continue;
    }
    if (TRANSACTION_CONTROL.test(statement) || END.test(statement)) return true;
    if (
      !inAtomicBody &&
      BEGIN_ATOMIC.test(statement) &&
      !EMPTY_ATOMIC.test(statement)
    )
      inAtomicBody = true;
  }
  return false;
}

/** How long a run waits for the migration lock, or for a lock on a table it changes. */
export const LOCK_WAIT_SECONDS = 60;
/** How long one statement of a migration file may run (statement_timeout is per statement). */
export const STATEMENT_TIMEOUT_SECONDS = 600;

const LOCK_NOT_AVAILABLE = "55P03";
const QUERY_CANCELED = "57014";

/** What a timeout's code means, for the message. */
function explainCode(file, code) {
  if (code === LOCK_NOT_AVAILABLE)
    return file
      ? ` (lock timeout: a table it changes stayed locked by other sessions for ${LOCK_WAIT_SECONDS} s). Nothing was applied`
      : ` (lock timeout: another migration run, a build or npm run db:migrate, held the migration lock for ${LOCK_WAIT_SECONDS} s). Nothing was applied; run again once it has finished`;
  if (code === QUERY_CANCELED)
    return ` (statement timeout: a statement in the file ran longer than ${STATEMENT_TIMEOUT_SECONDS} s). Nothing was applied`;
  return "";
}

/**
 * A failed migration: the file it failed in (none when it failed before any) and the
 * error code, with what a timeout's code means.
 */
export class MigrationError extends Error {
  constructor(file, code) {
    super(
      (file
        ? `Migration failed in ${file}: ${code}`
        : `Migration failed: ${code}`) + `${explainCode(file, code)}.`,
    );
    this.name = "MigrationError";
    this.file = file;
    this.code = code;
  }
}

/**
 * Applies the pending files in `directory` through `sql` (a postgres.js client): one
 * transaction, under an advisory lock, recorded in the ledger. Returns the files applied.
 * Throws a MigrationError that holds the file name and the error code only: a driver's
 * message can echo connection details or a row value.
 */
export async function applyPending(sql, directory) {
  const files = await listMigrations(directory);
  let current;
  try {
    return await sql.begin(async (tx) => {
      // For this transaction only: bounded waits, the lock below included.
      await tx.unsafe(
        `set local lock_timeout = '${LOCK_WAIT_SECONDS}s'; set local statement_timeout = '${STATEMENT_TIMEOUT_SECONDS}s'`,
      );
      await tx`select pg_advisory_xact_lock(hashtext('emsp-starter:migrations'))`;
      await tx.unsafe(LEDGER_SQL);
      const recorded =
        await tx`select filename from public.emsp_schema_migrations`;
      const known = new Set(recorded.map((row) => row.filename));
      // Read and check every pending file before running any: a transaction statement
      // left in one would end this transaction early and break all-or-nothing.
      const pending = [];
      for (const filename of files) {
        if (known.has(filename)) continue;
        current = filename;
        const source = await readFile(new URL(filename, directory), "utf8");
        const stripped = stripTransaction(source);
        if (hasTransactionControl(stripped))
          throw new MigrationError(filename, "transaction control in file");
        pending.push([filename, stripped]);
      }
      const changed = [];
      for (const [filename, stripped] of pending) {
        current = filename;
        await tx.unsafe(stripped);
        await tx`insert into public.emsp_schema_migrations (filename) values (${filename})`;
        changed.push(filename);
      }
      current = undefined;
      return changed;
    });
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    const code =
      typeof error?.code === "string" && /^[A-Z0-9_]{1,32}$/i.test(error.code)
        ? error.code
        : "connection error";
    throw new MigrationError(current, code);
  }
}

export const MIGRATIONS_DIRECTORY = new URL(
  "../supabase/migrations/",
  import.meta.url,
);

/**
 * Connects with `database` (from databaseUrl) and applies the pending migrations in
 * `directory` (supabase/migrations unless a test passes a fixture folder).
 * Logs names only, never the connection string: it holds the database password.
 */
export async function migrate(
  database,
  { log = console.log, directory = MIGRATIONS_DIRECTORY } = {},
) {
  log(`Connecting with ${database.name}.`);
  const { default: postgres } = await import("postgres");
  const sql = postgres(database.url, {
    ssl: "require",
    max: 1,
    // A transaction-mode pooler (POSTGRES_URL) keeps no prepared statements.
    prepare: false,
    connect_timeout: 15,
    onnotice: () => {},
  });
  try {
    const applied = await applyPending(sql, directory);
    log(
      applied.length
        ? `Migrations applied: ${applied.join(", ")}`
        : "Schema is current. No changes applied.",
    );
    return applied;
  } finally {
    await sql.end({ timeout: 5 }).catch(() => {});
  }
}

/**
 * `npm run db:migrate`. `directory` is for tests/migrate-postgres.mjs, which runs this
 * entry on a fixture folder; the command itself always uses supabase/migrations.
 */
export async function main(directory = MIGRATIONS_DIRECTORY) {
  const database = databaseUrl(process.env);
  if (!database) {
    console.error(
      `Add ${DB_URL_NAMES[0]} (or ${DB_URL_NAMES.slice(1).join(" or ")}) to .env.local, or run the SQL files in supabase/migrations in filename order in the Supabase SQL editor.`,
    );
    process.exit(1);
  }
  try {
    await migrate(database, { directory });
  } catch (error) {
    console.error(
      error instanceof MigrationError
        ? error.message
        : "Migration failed: connection error.",
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
