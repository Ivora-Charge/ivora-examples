import { guestPreflight } from "@/lib/guests/api";
import { receiptEmailRoute } from "@/lib/guests/after-routes";
import { installDriverAppListeners } from "@/lib/driver-app/listen";

// Guest data: read at request time, never cached. Off (404) unless GUEST_CHARGING is on.
export const dynamic = "force-dynamic";

// Commands, payments and demo charging act on what happens here.
installDriverAppListeners();

/** Emails the receipt again, to the address saved on the charge only. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return receiptEmailRoute(request, (await params).id);
}

export function OPTIONS(request: Request) {
  return guestPreflight(request, "POST");
}
