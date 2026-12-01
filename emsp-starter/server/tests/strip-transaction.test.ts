import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import {
  hasTransactionControl,
  stripTransaction,
} from "../scripts/migrate.mjs";

describe("stripTransaction", () => {
  it("removes begin; and commit; at the file's edges", () => {
    expect(stripTransaction("begin;\ncreate table a (x int);\ncommit;\n")).toBe(
      "create table a (x int);",
    );
  });

  it("removes begin; after a line-comment header and keeps the header", () => {
    const sql =
      "-- Header\n-- more\nbegin;\n\ncreate table a (x int);\ncommit;\n";
    expect(stripTransaction(sql)).toBe(
      "-- Header\n-- more\ncreate table a (x int);",
    );
  });

  it("removes begin; after a block comment", () => {
    const out = stripTransaction(
      "/* a\n begin; */\nBEGIN;\nselect 1;\nCOMMIT;",
    );
    expect(out).toBe("/* a\n begin; */\nselect 1;");
  });

  it("leaves a begin; that is not the first statement, and files without one", () => {
    expect(stripTransaction("select 1;\nbegin;\nselect 2;")).toBe(
      "select 1;\nbegin;\nselect 2;",
    );
    expect(stripTransaction("-- begin;\nselect 1;")).toBe(
      "-- begin;\nselect 1;",
    );
  });

  it.each([
    "begin;",
    "BEGIN;",
    "begin ;",
    "begin transaction;",
    "Begin  Work ;",
    "begin\nwork;",
    "start transaction;",
    "START TRANSACTION ;",
  ])("removes the opening %j after a header", (opening) => {
    expect(
      stripTransaction(`-- Header\n${opening}\nselect 1;\ncommit;\n`),
    ).toBe("-- Header\nselect 1;");
  });

  it.each(["commit;", "commit ;", "COMMIT TRANSACTION;", "commit work ;"])(
    "removes the closing %j",
    (closing) => {
      expect(stripTransaction(`begin;\nselect 1;\n${closing}\n`)).toBe(
        "select 1;",
      );
    },
  );

  it("leaves a last statement that only ends in commit;", () => {
    for (const sql of [
      "select 1;\nxcommit;",
      "drop table autocommit;",
      "select 1;\ndrop table autocommit;",
      'select 1;\ndrop table "commit";',
    ])
      expect(stripTransaction(sql)).toBe(sql);
  });

  it("removes a commit; that follows a ; directly", () => {
    expect(stripTransaction("begin;\nselect 1;commit;")).toBe("select 1;");
  });

  it("removes a commit; followed by a line comment and keeps the comment", () => {
    expect(stripTransaction("begin;\nselect 1;\ncommit; -- note\n")).toBe(
      "select 1;\n-- note",
    );
    expect(stripTransaction("select 1;\nCOMMIT WORK;\t--done")).toBe(
      "select 1;\n--done",
    );
  });

  it("removes a final commit; when comments follow it on later lines, and keeps them", () => {
    expect(
      stripTransaction("begin;\nselect 1;\ncommit;\n-- end\n-- of file\n"),
    ).toBe("select 1;\n-- end\n-- of file");
    expect(
      stripTransaction("select 1;\ncommit;\n\n/* done\n commit; */\n"),
    ).toBe("select 1;\n/* done\n commit; */");
    expect(stripTransaction("select 1;\ncommit; -- a\n/* b */ -- c\n")).toBe(
      "select 1;\n-- a\n/* b */ -- c",
    );
    expect(stripTransaction("commit;\n-- only comment after")).toBe(
      "-- only comment after",
    );
  });

  it("does not take a commit inside a trailing comment, string or body for the closing one", () => {
    for (const sql of [
      "select 1;\n-- commit;",
      "select 1;\n/* commit; */",
      "select 'x\ncommit;'",
      "do $$ begin\ncommit;\n$$",
    ])
      expect(stripTransaction(sql)).toBe(sql);
  });

  it("runs in linear time on a long run of whitespace", () => {
    const start = performance.now();
    expect(stripTransaction(" ".repeat(200_000) + "commit;")).toBe("");
    expect(stripTransaction("select 1;" + " ".repeat(200_000) + "x")).toBe(
      "select 1;" + " ".repeat(200_000) + "x",
    );
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("leaves statements that only start like a transaction keyword", () => {
    for (const sql of [
      "beginning_marker;\nselect 1;",
      "begin isolation level serializable;\nselect 1;",
      "start transaction_log;\nselect 1;",
      "begin work_queue;\nselect 1;",
    ])
      expect(stripTransaction(sql)).toBe(sql);
    expect(stripTransaction("select 1;\ncommit_log;")).toBe(
      "select 1;\ncommit_log;",
    );
  });

  it("does not parse nested block comments: a begin; after one stays", () => {
    // Postgres allows /* a /* b */ c */; the header match ends at the first */.
    const sql = "/* a /* b */ c */\nbegin;\nselect 1;";
    expect(stripTransaction(sql)).toBe(sql);
  });

  it("leaves no transaction statement in any shipped migration", () => {
    const dir = new URL("../supabase/migrations/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql"))) {
      const out = stripTransaction(readFileSync(new URL(f, dir), "utf8"));
      expect(out, f).not.toMatch(
        /^\s*(begin|commit|start\s+transaction)(\s+(transaction|work))?\s*;\s*$/im,
      );
    }
  });

  it("leaves no top-level transaction control in any shipped migration", () => {
    const dir = new URL("../supabase/migrations/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql")))
      expect(
        hasTransactionControl(
          stripTransaction(readFileSync(new URL(f, dir), "utf8")),
        ),
        f,
      ).toBe(false);
  });
});

describe("hasTransactionControl", () => {
  it.each([
    "commit;",
    "select 1; COMMIT work;",
    "select 1;\nrollback;",
    "select 1; begin;",
    "select 1; begin isolation level serializable;",
    "select 1; start transaction;",
    "select 1;\n  Commit\n;",
    "select 1;\ncommit",
    "create table t (a int);\nend;\ncreate table u (a int);",
    "select 1; END TRANSACTION;",
    "select 1; end work;",
    "select 1; end and no chain;",
    "select 1;\nabort;",
    "select 1; ABORT work;",
    "select 1; prepare transaction 'x';",
    // A stray end after a begin atomic function, whose body its own end closes.
    "create function g() returns int language sql begin atomic select 1; end;\nend;",
    "create function g() returns int language sql begin atomic select 1; select 2; end;\nend;",
    // An empty body (begin atomic end) needs no later end.
    "create function h() returns void language sql begin atomic end;\nend;",
  ])("finds %j", (sql) => {
    expect(hasTransactionControl(sql)).toBe(true);
  });

  it.each([
    "select 1;",
    "-- commit;\nselect 1;",
    "/* a /* nested rollback; */ begin; */ select 1;",
    "select 'commit;', \"begin\";",
    "select E'it\\'s; commit;';",
    "create function f() returns void language plpgsql as $f$ begin commit; end $f$;",
    "do $$ begin rollback; end $$;",
    "drop table autocommit;",
    "select commit_log from t;",
    "create function g() returns int language sql begin atomic select 1; end;",
    "create function g() returns int language sql begin atomic select 1; select 2; end;\ncreate table t (a int);",
    "create function g() returns int language sql begin atomic select case when true then 1 end; end;",
    "create function h() returns void language sql begin atomic end;\ncreate table t (a int);",
    "select case when true then 1 end;",
    'create table t ("end" int, abort_reason text);',
    "drop table abortive;",
    "-- end;\nselect 'end;';",
  ])("ignores %j", (sql) => {
    expect(hasTransactionControl(sql)).toBe(false);
  });
});
