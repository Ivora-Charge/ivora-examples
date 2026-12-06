import type { Metadata } from "next";
import { isDemo } from "@/lib/server/demo";
import { Head } from "../ui/kit";
import { Gated } from "../ui/parts";
import { GuestSupport } from "./guest-admin";

export const metadata: Metadata = { title: "Guest support" };

const ID = /^[0-9a-f-]{36}$/i;

export default async function GuestSupportPage({
  searchParams,
}: {
  searchParams: Promise<{ charge?: string | string[] }>;
}) {
  // A link from another page names the charge to open.
  const { charge } = await searchParams;
  return (
    <>
      <Head
        crumbs={["Charging"]}
        title="Guest support"
        lead="Charges made without an account: find one, stop it for a driver who cannot, block from guest charging, and send its link or receipt again to the address saved with it."
      />
      <Gated what="support guest charges">
        <GuestSupport
          demo={isDemo()}
          charge={
            typeof charge === "string" && ID.test(charge) ? charge : undefined
          }
        />
      </Gated>
    </>
  );
}
