import { preflight } from "@/lib/accounts/api";
import { installDriverAppListeners } from "@/lib/driver-app/listen";
import { startRoute } from "@/lib/payments/routes";

// Driver data: read at request time, never cached.
export const dynamic = "force-dynamic";

// The card hold and the START_SESSION request (and, for a stop, the STOP_SESSION request)
// run inside this request. Stopped between them, a start leaves a hold and a claimed
// command until the sweep ends them. 60 s is the most the free plan allows when Fluid
// compute is off; raise it in vercel.json "functions" or here (README: Deploy).
export const maxDuration = 60;

// Commands tell the driver when they fail; demo mode plays the mock CPO's side.
installDriverAppListeners();

/** Starts charging: a card hold, then START_SESSION to the charger's CPO. */
export function POST(request: Request) {
  return startRoute(request);
}

export function OPTIONS(request: Request) {
  return preflight(request, "POST");
}
