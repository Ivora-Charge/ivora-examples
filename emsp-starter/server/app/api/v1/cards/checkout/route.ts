import { preflight } from "@/lib/accounts/api";
import { checkoutRoute } from "@/lib/payments/routes";

// Driver data: read at request time, never cached.
export const dynamic = "force-dynamic";

/** Stripe's hosted page that adds a card, for the web app. */
export function POST(request: Request) {
  return checkoutRoute(request);
}

export function OPTIONS(request: Request) {
  return preflight(request, "POST");
}
