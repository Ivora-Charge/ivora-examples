import type { Metadata } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { Logo } from "@/brand/Logo";
import { driverDisplayName } from "@/lib/server/driver-name";
import ThemeToggle from "../theme-toggle";

/** Per request: in live mode the name is the operator's saved business name. */
async function name() {
  await connection();
  return driverDisplayName();
}

/** The driver pages' tab title: who the driver pays, not the staff workspace name. */
export async function generateMetadata(): Promise<Metadata> {
  const n = await name();
  return { title: { default: n, template: `%s · ${n}` } };
}

/**
 * Driver pages (the sticker page and the demo checkout): phone-first, one column, the
 * operator's name on top and no staff navigation. Reads no session.
 */
export default async function DriverLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <div className="driver-shell">
      <header className="driver-bar">
        <p className="driver-operator">
          <Logo size={28} />
          <span>{await name()}</span>
        </p>
        <ThemeToggle />
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
