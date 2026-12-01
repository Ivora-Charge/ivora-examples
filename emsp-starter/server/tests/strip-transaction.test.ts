import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { stripTransaction } from "../scripts/migrate.mjs";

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
});
