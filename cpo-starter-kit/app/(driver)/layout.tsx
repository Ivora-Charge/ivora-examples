import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Logo } from "@/brand/Logo";
import { config } from "@/lib/server/env";
import ThemeToggle from "../theme-toggle";

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function generateMetadata(): Metadata {
  const name = upperFirst(config.driverName);
  return { title: { default: name, template: `%s · ${name}` } };
}

/**
 * Driver pages (the sticker page and the demo checkout): phone-first, one column, the
 * operator's name on top and no staff navigation. Reads no session.
 */
export default function DriverLayout({ children }: { children: ReactNode }) {
  return (
    <div className="driver-shell">
      <header className="driver-bar">
        <p className="driver-operator">
          <Logo size={28} />
          <span>{upperFirst(config.driverName)}</span>
        </p>
        <ThemeToggle />
      </header>
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
