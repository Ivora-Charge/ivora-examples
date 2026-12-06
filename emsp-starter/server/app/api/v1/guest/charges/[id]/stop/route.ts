import { guestPreflight } from "@/lib/guests/api";
import { stopRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// The STOP_SESSION request runs inside this request and waits for the CPO's answer.
export const maxDuration = 300;

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** Stops this charge's running session: its guest, or its link. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return stopRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "POST");
}
