import { guestPreflight } from "@/lib/guests/api";
import { linkRoute, changeLinkRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** The charge's link (GET), replaced or turned off (POST): its guest only. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return linkRoute(request, (await params).id);
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return changeLinkRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET, POST");
}
