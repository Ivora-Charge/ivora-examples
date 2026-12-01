import type { Metadata } from "next";
import { isDemo } from "@/lib/server/demo";
import { isDriverReference } from "../drivers/reference";
import { Head } from "../ui/kit";
import { Gated } from "../ui/parts";
import { ProblemAdmin } from "./problem-admin";

export const metadata: Metadata = { title: "Problems" };

export default async function ProblemsPage({
  searchParams,
}: {
  searchParams: Promise<{ driver?: string | string[] }>;
}) {
  // A link from a driver's page names the driver; anything malformed shows all.
  const query = await searchParams;
  const driverRef = isDriverReference(query.driver) ? query.driver : "";
  return (
    <>
      <Head
        crumbs={["Charging"]}
        title="Problems"
        lead="What drivers report from the app at a charger: what went wrong, their words and, if they took one, a photo. Newest first."
      />
      <Gated what="see reported problems">
        <ProblemAdmin key={driverRef} demo={isDemo()} driverRef={driverRef} />
      </Gated>
    </>
  );
}
