import { guestPreflight } from "@/lib/guests/api";
import { receiptRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** The receipt of this charge, from its CDR: its guest, or its link. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return receiptRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "GET");
}
