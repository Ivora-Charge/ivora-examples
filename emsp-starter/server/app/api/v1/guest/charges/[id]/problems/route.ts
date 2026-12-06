import { guestPreflight } from "@/lib/guests/api";
import { guestProblemRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** Reports a problem about this charge: its guest only. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return guestProblemRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "POST");
}
