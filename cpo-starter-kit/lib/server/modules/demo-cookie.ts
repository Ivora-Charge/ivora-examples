import "server-only";
import { cookies } from "next/headers";
import { config } from "../env";
import {
  decodeDemoModules,
  encodeDemoModules,
  type DemoModuleStore,
} from "./demo";

const COOKIE = "cpo_demo_modules";

/** The visitor's own demo switches, in an HTTP-only cookie. Saved only by server actions. */
export function cookieDemoModules(): DemoModuleStore {
  return {
    async load() {
      return decodeDemoModules((await cookies()).get(COOKIE)?.value);
    },
    async save(state) {
      (await cookies()).set(COOKIE, encodeDemoModules(state), {
        httpOnly: true,
        sameSite: "lax",
        secure: config.appUrl.startsWith("https:"),
        path: "/",
        maxAge: 7 * 24 * 3600,
      });
    },
  };
}

/** Back to the deployment's defaults. */
export async function resetDemoModules() {
  (await cookies()).delete(COOKIE);
}
