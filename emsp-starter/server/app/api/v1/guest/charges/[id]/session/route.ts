import { guestPreflight } from "@/lib/guests/api";
import { sessionRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** The session, cost and payment of this charge: its guest, or its link. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return sessionRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET");
}
