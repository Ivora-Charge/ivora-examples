import { guestPreflight } from "@/lib/guests/api";
import { createGuestRoute, getGuestRoute } from "@/lib/guests/routes";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

/** The guest of this device (its secret: the cookie, or `Authorization: Guest`). */
export function GET(request: Request) {
  return getGuestRoute(request);
}

/** Makes this device's guest, or answers the one it has. */
export function POST(request: Request) {
  return createGuestRoute(request);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET, POST");
}
