import Link from "next/link";
import { moduleDef, MODULE_DEFS, type ModuleKey } from "@/lib/modules";
import { stateOf, type ModulesView } from "@/lib/server/modules";
import { PageHeader } from "@/app/ui/page-header";
import { resetDemoModulesAction } from "./actions";
import { ModuleForm } from "./forms";

/** Where a module's state comes from, in words. */
function sourceText(
  from: "stored" | "env" | "default",
  upgrade: boolean,
  envVar: string,
) {
  if (upgrade) return "On since the upgrade";
  if (from === "stored") return "Set by an owner";
  if (from === "env") return `Deployment default (${envVar})`;
  return "Built-in default";
}

/** The page's content. Owners get the forms; managers read only. */
export function ModulesBody({
  canEdit,
  view,
  demo,
}: {
  canEdit: boolean;
  view: ModulesView;
  demo: boolean;
}) {
  return (
    <>
      <PageHeader
        title="Modules"
        description="Turn optional features on or off. A switch hides screens and stops jobs; it never grants or removes anyone's access."
      />
      {!canEdit && (
        <p className="note" role="note">
          Only an owner can change modules. You can see what each one does and
          which permissions it needs.
        </p>
      )}
      <p className="notice" role="note">
        Turning a module off changes nothing in Ivora: sites stay published to
        roaming partners, cards keep working, and tariffs keep their discounts.
        Nothing in the kit or in Ivora is deleted, so turning it on again shows
        the same data.
      </p>
      {view.unreadable && (
        <p className="error" role="alert">
          The saved switches could not be read, so the deployment defaults
          apply. If you run this deployment, check that the migrations ran (see
          the README).
        </p>
      )}
      {view.warnings.map((w) => (
        <p key={w} className="notice" role="note">
          {w}
        </p>
      ))}
      <ul className="module-list">
        {MODULE_DEFS.map((def) => {
          const on = view.switches[def.key];
          const { row, own } = stateOf(view, def.key);
          const blockedBy =
            def.requires && own.on && !on ? moduleDef(def.requires) : null;
          return (
            <li key={def.key}>
              <ModuleCard
                id={def.key}
                on={on}
                blockedBy={blockedBy?.label ?? null}
                requires={def.requires ? moduleDef(def.requires).label : null}
                source={sourceText(
                  own.from,
                  row?.source === "upgrade",
                  def.envVar,
                )}
              >
                {canEdit && (
                  <ModuleForm
                    module={def.key}
                    label={def.label}
                    rev={row?.rev ?? 0}
                    on={own.on}
                    hasRow={!!row}
                    limits={!!def.limits}
                  />
                )}
              </ModuleCard>
            </li>
          );
        })}
      </ul>
      {demo && canEdit && (
        <section className="card" aria-labelledby="demo-modules-heading">
          <h2 id="demo-modules-heading">Demo modules</h2>
          <p className="muted">
            Your demo switches are kept in your browser only and are never sent
            anywhere.
          </p>
          <form action={resetDemoModulesAction}>
            <button type="submit" className="button secondary">
              Reset the demo modules
            </button>
          </form>
        </section>
      )}
      <p>
        <Link href="/settings">Back to Settings</Link>
      </p>
    </>
  );
}

function ModuleCard({
  id,
  on,
  blockedBy,
  requires,
  source,
  children,
}: {
  id: ModuleKey;
  on: boolean;
  blockedBy: string | null;
  requires: string | null;
  source: string;
  children: React.ReactNode;
}) {
  const def = moduleDef(id);
  return (
    <section className="card" aria-labelledby={`module-${id}`}>
      <h2 id={`module-${id}`}>
        {def.label}{" "}
        <span className={on ? "pill ok" : "pill off"}>{on ? "On" : "Off"}</span>
      </h2>
      <p>{def.shows}</p>
      <p className="muted">
        {source}. {blockedBy && `Off because ${blockedBy} is off. `}
        {requires && !blockedBy && `Needs ${requires}. `}
      </p>
      <dl className="module-facts">
        <dt>API key scopes</dt>
        <dd>{def.scopes}</dd>
        {def.ivoraWrites && (
          <>
            <dt>Writes to Ivora</dt>
            <dd>{def.ivoraWrites}</dd>
          </>
        )}
        {def.limits && (
          <>
            <dt>Limits</dt>
            <dd>{def.limits}</dd>
          </>
        )}
        <dt>Role checks kept</dt>
        <dd>{def.roles}</dd>
        <dt>Stays active when off</dt>
        <dd>{def.staysActive}</dd>
      </dl>
      {children}
    </section>
  );
}
