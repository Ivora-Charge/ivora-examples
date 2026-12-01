import { notFound } from "next/navigation";
import { atLeast } from "@/lib/roles";
import { requireRole } from "@/lib/server/auth";
import { isDemo } from "@/lib/server/env";
import { currentModules } from "@/lib/server/modules";
import { Loading } from "@/app/loading-skeleton";
import { ModulesBody } from "./view";

export const metadata = { title: "Modules" };

async function Content({ canEdit }: { canEdit: boolean }) {
  const view = await currentModules();
  return <ModulesBody canEdit={canEdit} view={view} demo={isDemo()} />;
}

/**
 * Checks the role first (a real redirect or 404; technicians and viewers do not see
 * the page, and host users already get a 404 from requireRole), then the page behind
 * its loading skeleton. Owners change the switches; managers read.
 */
export default async function Page() {
  const me = await requireRole("viewer");
  if (!atLeast(me.role, "manager")) notFound();
  return (
    <Loading shape="list">
      <Content canEdit={me.role === "owner"} />
    </Loading>
  );
}
