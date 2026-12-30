"use client";

import { useActionState, useId } from "react";
import { EMPTY } from "@/lib/action-state";
import { Result } from "../../result";
import { setModuleAction } from "./actions";

/**
 * One module's buttons: turn on or off, and (when the owner set it) go back to the
 * deployment default. The revision is the one the page showed, so a change made by
 * someone else in between is refused instead of overwritten.
 */
export function ModuleForm({
  module,
  label,
  rev,
  on,
  hasRow,
  limits = false,
}: {
  module: string;
  label: string;
  rev: number;
  /** The module's own switch (before dependencies). */
  on: boolean;
  hasRow: boolean;
  /** The module states limits: turning it on needs the box ticked. */
  limits?: boolean;
}) {
  const [state, action, pending] = useActionState(setModuleAction, EMPTY);
  const tick = useId();
  return (
    <form action={action} className="module-actions">
      <input type="hidden" name="module" value={module} />
      <input type="hidden" name="rev" value={rev} />
      {limits && !on && (
        <div className="confirm">
          <input id={tick} type="checkbox" name="acknowledged" />
          <label htmlFor={tick}>
            {`I have read the limits of ${label} above`}
          </label>
        </div>
      )}
      <button
        type="submit"
        name="choice"
        value={on ? "off" : "on"}
        className={on ? "button secondary" : "button"}
        disabled={pending}
        aria-label={`${on ? "Turn off" : "Turn on"} ${label}`}
      >
        {on ? "Turn off" : "Turn on"}
      </button>
      {hasRow && (
        <button
          type="submit"
          name="choice"
          value="default"
          className="button secondary"
          disabled={pending}
          aria-label={`Use the deployment default for ${label}`}
        >
          Use the deployment default
        </button>
      )}
      <Result state={state} />
    </form>
  );
}
