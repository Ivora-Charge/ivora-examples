import { guestPreflight } from "@/lib/guests/api";
import { cardStepRoute } from "@/lib/guests/routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// The confirm may send START_SESSION inside this request.
export const maxDuration = 60;

installDriverAppListeners();

/** After the return from Stripe's card step: confirms the hold, which starts the charge. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return cardStepRoute(request, (await params).id, "confirm");
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "POST");
}
