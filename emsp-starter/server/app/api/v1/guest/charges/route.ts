import { guestPreflight } from "@/lib/guests/api";
import { listGuestChargesRoute, startChargeRoute } from "@/lib/guests/routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// The card step is opened on Stripe inside this request.
export const maxDuration = 60;

// Commands tell the driver when they fail; demo mode plays the mock CPO's side.
installDriverAppListeners();

/** This guest's charges, newest first. */
export function GET(request: Request) {
  return listGuestChargesRoute(request);
}

/** The first step of a guest start: the checks, the claim, then the card step. */
export function POST(request: Request) {
  return startChargeRoute(request);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET, POST");
}
