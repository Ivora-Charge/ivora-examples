import { guestPreflight } from "@/lib/guests/api";
import { listGuestChargesRoute } from "@/lib/guests/routes";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

/** This guest's charges, newest first. */
export function GET(request: Request) {
  return listGuestChargesRoute(request);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET");
}
