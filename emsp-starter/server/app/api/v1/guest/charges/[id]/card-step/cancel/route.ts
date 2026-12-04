import { guestPreflight } from "@/lib/guests/api";
import { cardStepRoute } from "@/lib/guests/routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// The confirm may send START_SESSION inside this request.
export const maxDuration = 60;

installDriverAppListeners();

/** Ends the card step: never starts a charge, and releases any hold. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return cardStepRoute(request, (await params).id, "cancel");
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "POST");
}
