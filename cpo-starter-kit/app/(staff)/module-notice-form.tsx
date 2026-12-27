"use client";

import { useActionState } from "react";
import { EMPTY } from "@/lib/action-state";
import { acknowledgeModuleAction } from "./module-notice-actions";
import { Result } from "./result";

/** The banner's one button: acknowledge the module's notice. */
export function AcknowledgeNoticeForm({
  module,
  label,
}: {
  module: string;
  label: string;
}) {
  const [state, action, pending] = useActionState(
    acknowledgeModuleAction,
    EMPTY,
  );
  return (
    <form action={action} className="module-actions">
      <input type="hidden" name="module" value={module} />
      <button
        type="submit"
        className="button"
        disabled={pending}
        aria-label={`Acknowledge the notice of ${label}`}
      >
        Acknowledge
      </button>
      <Result state={state} />
    </form>
  );
}
