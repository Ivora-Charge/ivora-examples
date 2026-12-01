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

  it("leaves no begin; or commit; statement in any shipped migration", () => {
    const dir = new URL("../supabase/migrations/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".sql"))) {
      const out = stripTransaction(readFileSync(new URL(f, dir), "utf8"));
      expect(out, f).not.toMatch(/^\s*(begin|commit);\s*$/im);
    }
  });
});
