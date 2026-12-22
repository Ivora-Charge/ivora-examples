import { checkNetworkReader, currentStaff } from "@/lib/server/auth";
import { hostStore } from "@/lib/server/hosts";
import { loadHostFilter } from "@/lib/server/hosts/filter";
import {
  csvFileName,
  getReports,
  loadReportsContext,
  reportFilter,
  sessionsCsv,
} from "@/lib/server/reports";

export const dynamic = "force-dynamic";
/**
 * The export reads only the kit's database and stops CSV_SECONDS (45) after the
 * request began, counting the site and charger reads before it, so the download fails
 * visibly rather than running into this limit.
 */
export const maxDuration = 60;

const text = (body: string, status: number) =>
  new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });

/**
 * GET /reports/export: the Reports page's sessions (same period and filters) as CSV,
 * streamed. Viewers and above; the columns are in the README.
 */
export async function GET(request: Request) {
  return exportCsv(request, false);
}

/**
 * HEAD /reports/export: the same auth result, filter checks and headers as GET, with
 * no body. Declared so Next.js does not answer HEAD by running GET, which would start
 * the CSV stream; this one never reads session rows.
 *
 * HEAD does not count the rows, so it answers 200 in cases where GET may answer 422
 * (too many rows), 502 (database error) or 504 (out of time). A 200 from HEAD says the
 * request is allowed and its filters are valid, not that the export will succeed.
 */
export async function HEAD(request: Request) {
  return exportCsv(request, true);
}

async function exportCsv(request: Request, headOnly: boolean) {
  const startedAt = Date.now();
  let staff;
  try {
    staff = checkNetworkReader(await currentStaff());
  } catch {
    return text("This needs the Viewer role or higher.", 403);
  }
  if (!staff) return text("Sign in first.", 401);
  const d = getReports();
  const params = new URL(request.url).searchParams;
  // A host user's export is their host's chargers only, whatever the URL says.
  const hosts = await loadHostFilter(
    hostStore(),
    staff,
    params.get("host") ?? undefined,
  );
  const r = await loadReportsContext(d, staff, params, {
    filter: hosts.scope,
  });
  if (!r.ok) return text(r.error, 502);
  if (r.context.queryError) return text(r.context.queryError, 400);
  if (r.context.unknownStation && r.context.hostView)
    return text("Not found.", 404);
  const headers = {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${csvFileName(r.context.query)}"`,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  if (headOnly) return new Response(null, { headers });
  const csv = await sessionsCsv(
    d,
    reportFilter(staff, r.context),
    r.context.places,
    { startedAt },
  );
  if (!csv.ok) return text(csv.error, csv.status);
  return new Response(csv.body, { headers });
}
