"use client";

import Link from "next/link";
import { useList } from "../ui/use-action";
import { guestHealthAction, type GuestHealthState } from "./actions";

/** The entries of guest charging that wait for a person. */
export function GuestHealthList({ state }: { state: GuestHealthState }) {
  const entries = state.entries ?? [];
  if (!entries.length) return null;
  return (
    <section className="stack" aria-labelledby="guest-health-h">
      <h2 id="guest-health-h">Guest charging</h2>
      {entries.map((e, i) => (
        <div key={`${e.kind}-${i}`} className="msg wait" role="note">
          <p className="t">
            <span>{e.title}</span>
          </p>
          <p>{e.detail}</p>
          {e.operators && (
            <p className="small">
              {e.operators
                .map(
                  (o) =>
                    `${o.countryCode}-${o.partyId} at ${state.peers?.[o.peerId] ?? o.peerId}`,
                )
                .join(", ")}
            </p>
          )}
          {e.commandId && (
            <p>
              <Link href={`/admin/guests?charge=${e.commandId}`}>
                Open this charge
              </Link>
            </p>
          )}
          {e.kind === "no_running_cost" && (
            <p>
              <Link href="/admin/settings">Open Settings</Link>
            </p>
          )}
        </div>
      ))}
    </section>
  );
}

/** On Setup and Health: nothing at all while there is nothing to look at. */
export function GuestHealth() {
  const list = useList(guestHealthAction);
  return <GuestHealthList state={list.state} />;
}
