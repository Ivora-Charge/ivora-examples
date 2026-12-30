// `npm run db:migrate` (scripts/migrate.mjs main) on another folder of migration files:
// node tests/support/migrate-folder.mjs <folder>. Same connection string, connection
// options, messages and exit code as the command; only the folder differs. For
// tests/migrate-postgres.mjs, which needs a folder with a file the runner must refuse.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { main } from "../../scripts/migrate.mjs";

const folder = process.argv[2];
if (!folder) {
  console.error("Usage: node tests/support/migrate-folder.mjs <folder>");
  process.exit(2);
}
await main(pathToFileURL(resolve(folder) + "/"));
