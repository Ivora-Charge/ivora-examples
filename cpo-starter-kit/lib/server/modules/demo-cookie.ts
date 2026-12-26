import "server-only";
import { cookies } from "next/headers";
import { config } from "../env";
import {
  decodeDemoModules,
  decodeDemoNotices,
  encodeDemoModules,
  encodeDemoNotices,
  type DemoModuleStore,
  type DemoNoticeStore,
} from "./demo";

const COOKIE = "cpo_demo_modules";
const NOTICES_COOKIE = "cpo_demo_module_notices";

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: config.appUrl.startsWith("https:"),
  path: "/",
  maxAge: 7 * 24 * 3600,
});

/** The visitor's own demo switches, in an HTTP-only cookie. Saved only by server actions. */
export function cookieDemoModules(): DemoModuleStore {
  return {
    async load() {
      return decodeDemoModules((await cookies()).get(COOKIE)?.value);
    },
    async save(state) {
      (await cookies()).set(COOKIE, encodeDemoModules(state), cookieOptions());
    },
  };
}

/** The visitor's own acknowledged notices, in an HTTP-only cookie. */
export function cookieDemoNotices(): DemoNoticeStore {
  return {
    async load() {
      return decodeDemoNotices((await cookies()).get(NOTICES_COOKIE)?.value);
    },
    async save(state) {
      (await cookies()).set(
        NOTICES_COOKIE,
        encodeDemoNotices(state),
        cookieOptions(),
      );
    },
  };
}

/** Back to the deployment's defaults, with no notice acknowledged. */
export async function resetDemoModules() {
  const jar = await cookies();
  jar.delete(COOKIE);
  jar.delete(NOTICES_COOKIE);
}
