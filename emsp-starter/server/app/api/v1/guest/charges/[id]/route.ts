import { guestPreflight } from "@/lib/guests/api";
import { getGuestChargeRoute } from "@/lib/guests/routes";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

/** One of this guest's charges; any other charge is a 404. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return getGuestChargeRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET");
}
