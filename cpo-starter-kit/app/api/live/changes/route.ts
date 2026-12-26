import { createHash } from "node:crypto";
import { checkNetworkReader, currentStaff } from "@/lib/server/auth";
import { getLive } from "@/lib/server/live";

export const dynamic = "force-dynamic";

/**
 * What open Live pages poll every few seconds: a version that changes when an Ivora
 * webhook arrives or a command changes. It reads the kit's own database only, never
 * the Ivora API, so polling it costs no API requests; a page re-reads the API only
 * when the version moves. The cue is the same for everyone at the operator, host
 * users included: it says that something changed, never what, where or when.
 */
export async function GET() {
  let staff;
  try {
    staff = checkNetworkReader(await currentStaff());
  } catch {
    staff = null;
  }
  if (!staff)
    return Response.json(
      { error: "sign in" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  try {
    // Only a digest leaves the server: the version is made of the times of the
    // operator's latest webhook event and command, which a host user is not shown.
    const version = createHash("sha256")
      .update(await getLive().store.version(staff.operatorId))
      .digest("base64url")
      .slice(0, 22);
    return Response.json(
      { version },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (e) {
    console.error("cpo-starter-kit: live changes failed:", {
      error: e instanceof Error ? e.name : "error",
    });
    return Response.json({ error: "unavailable" }, { status: 503 });
  }
}
