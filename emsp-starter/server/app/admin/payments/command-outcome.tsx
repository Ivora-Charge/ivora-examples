import { DELIVERY_TEXT, type CommandOutcome } from "@/lib/commands/outcome";
import { utc } from "../ui/kit";

/** A charge's command outcome: read-only facts, for the payment page. */
export function CommandFacts({ c }: { c: CommandOutcome }) {
  const rows: [string, string | null][] = [
    ["Command status", c.status],
    ["Delivery", DELIVERY_TEXT[c.delivery]],
    ["Peer", c.peer],
    ["Party", c.party],
    ["Error", c.error || null],
    ["Response result", c.responseResult],
    ["Result", c.result],
    ["Late result", c.lateResult],
    ["Peer message", c.peerMessage || null],
    ["Sent", c.sentAt ? utc(c.sentAt) : null],
    ["Finished", c.finishedAt ? utc(c.finishedAt) : null],
  ];
  return (
    <dl className="facts small" aria-label="Command outcome">
      {rows
        .filter(([, v]) => v !== null)
        .map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
    </dl>
  );
}

/** One line for a table: delivery, then the error or the CPO's answer. */
export function commandSummary(c: CommandOutcome): string {
  const answer = [c.responseResult, c.result].filter(Boolean).join(" / ");
  return [DELIVERY_TEXT[c.delivery], answer, c.error]
    .filter(Boolean)
    .join(" · ");
}
