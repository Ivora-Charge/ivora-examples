import { test } from "@playwright/test";

// Logins are limited per client (10 per 15 minutes per role) in the server's
// memory, and the dev server sees one address for every test. Call this at the
// top of a spec so each test, repeat (--repeat-each) and retry sends its own
// x-forwarded-for and gets its own quota. The limiter itself is untouched; the
// web server in playwright.config.ts trusts that header for this purpose.
export function ownLoginQuota() {
  test.beforeEach(async ({ context }, info) => {
    const id = [
      info.project.name,
      info.file.split(/[\\/]/).pop(),
      info.title,
      info.repeatEachIndex,
      info.retry,
    ].join("|");
    // The server keeps only the text after the last comma of this header, so a
    // comma in a test title would let tests share one bucket across projects.
    const key = id.replaceAll(",", ";");
    await context.setExtraHTTPHeaders({ "x-forwarded-for": `e2e:${key}` });
  });
}
