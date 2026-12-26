import Link from "next/link";
import { moduleDef } from "@/lib/modules";
import { atLeast } from "@/lib/roles";
import { stateOf, type ModulesView } from "@/lib/server/modules";
import type { Staff } from "@/lib/server/team/types";
import { AcknowledgeNoticeForm } from "./module-notice-form";

/** How the module was switched on without its tick box, in words. */
function switchedOnBy(view: ModulesView, key: ModulesView["pending"][number]) {
  const { row, own } = stateOf(view, key);
  if (row?.source === "upgrade") return "by the upgrade that added modules";
  if (own.from === "env")
    return `by this deployment's ${moduleDef(key).envVar} variable`;
  return "before this notice was asked for";
}

/**
 * A banner per module that is on but whose notice ("Writes to Ivora" and "Limits") no
 * owner or manager of the operator has acknowledged (ModulesView.pending). Owners and
 * managers only; nobody else can act on it. Until it is acknowledged the module writes
 * nothing to Ivora. It changes nobody's access, host users' included.
 */
export function ModuleNotices({ me, view }: { me: Staff; view: ModulesView }) {
  if (me.role === "host" || me.host || !atLeast(me.role, "manager"))
    return null;
  return view.pending.map((key) => {
    const def = moduleDef(key);
    return (
      <section
        key={key}
        className="notice"
        role="region"
        aria-labelledby={`notice-${key}-heading`}
      >
        <h2 id={`notice-${key}-heading`}>
          {def.label}: please read and acknowledge
        </h2>
        <p>
          {def.label} was switched on {switchedOnBy(view, key)}, so nobody on
          your team has acknowledged what it writes to Ivora and its limits yet.
          Until an owner or a manager does, it writes nothing to Ivora.
          Nobody&apos;s access changes either way.
        </p>
        <dl className="module-facts">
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
        </dl>
        <p>
          An owner can also turn it off in{" "}
          <Link href="/settings/modules">Settings → Modules</Link>.
        </p>
        <AcknowledgeNoticeForm module={key} label={def.label} />
      </section>
    );
  });
}
