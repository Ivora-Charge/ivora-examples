import type { Metadata } from "next";
import { isDemo } from "@/lib/server/demo";
import { Head } from "../ui/kit";
import { Gated } from "../ui/parts";
import { SettingsAdmin } from "./settings-admin";

export const metadata: Metadata = { title: "Settings" };

export default function SettingsPage() {
  return (
    <>
      <Head
        crumbs={["Settings"]}
        title="Guest charging"
        lead="How a charge without an account is settled when it costs more than its card hold, and the limit of one session."
      />
      <Gated what="change guest charging">
        <SettingsAdmin demo={isDemo()} />
      </Gated>
    </>
  );
}
