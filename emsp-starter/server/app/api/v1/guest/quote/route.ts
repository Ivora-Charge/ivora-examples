import { guestPreflight } from "@/lib/guests/api";
import { quoteRoute } from "@/lib/guests/routes";

// Read at request time, never cached: the price is pulled just before. Off (404) unless
// GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

/** The price, the hold and the terms of a guest charge at one connector. */
export function GET(request: Request) {
  return quoteRoute(request);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET");
}
