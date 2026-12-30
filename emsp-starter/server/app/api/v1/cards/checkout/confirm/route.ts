import { preflight } from "@/lib/accounts/api";
import { checkoutConfirmRoute } from "@/lib/payments/routes";

// Driver data: read at request time, never cached.
export const dynamic = "force-dynamic";

/** Back from Stripe's page: is the card saved, and does it pay for charging? */
export function POST(request: Request) {
  return checkoutConfirmRoute(request);
}

export function OPTIONS(request: Request) {
  return preflight(request, "POST");
}
