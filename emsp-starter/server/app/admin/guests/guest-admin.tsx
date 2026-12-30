"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { formatMinorAmount } from "@/lib/locations/pricing";
import type {
  GuestBlockRow,
  GuestChargeDetail,
  GuestChargeRow,
} from "@/lib/guests/support";
import { REVIEW_TEXT } from "../payments/payment-facts";
import { MODE_NAMES, SHORTFALL_TEXT } from "../settings/names";
import { useAdmin } from "../ui/admin-context";
import { Result, utc } from "../ui/kit";
import { ActionForm, ConfirmButton } from "../ui/parts";
import { fields, useAction, useList, useRun } from "../ui/use-action";
import {
  blockGuestAction,
  emailGuestAction,
  findGuestChargesAction,
  guestBlocksAction,
  guestChargeAction,
  liftBlockAction,
  stopGuestAction,
  type GuestSupportState,
} from "./actions";

const KIND: Record<GuestBlockRow["kind"], string> = {
  card: "Card",
  client: "Network address",
  guest: "Device",
};

const LINK: Record<GuestChargeDetail["link"], string> = {
  on: "Works",
  off: "Turned off by the guest",
  expired: "Expired",
  no_hold: "None: no card hold was placed",
  no_address: "None: no web address for links (DRIVER_APP_URL)",
};

const amount = (minor: number | null, currency: string | null) =>
  minor === null || !currency ? "none" : formatMinorAmount(minor, currency);

export function ChargeFacts({ d }: { d: GuestChargeDetail }) {
  const p = d.payment;
  const rows: [string, string | null][] = [
    ["Reference", d.reference],
    ["Charge", d.commandId],
    ["Guest", d.guestRef],
    ["Made", utc(d.createdAt)],
    ["Place", d.place],
    ["Charger", d.evse],
    ["Start", d.commandStatus],
    ["Card step ended", d.endReason],
    ["Session", d.session ? `${d.session.status}, ${d.session.kwh} kWh` : null],
    ["Payment", p?.id ?? null],
    ["Payment status", p?.status ?? null],
    ["Stripe PaymentIntent", p?.paymentIntentId ?? null],
    ["Mode", p?.settlementMode ? MODE_NAMES[p.settlementMode] : null],
    ["Hold", p ? amount(d.hold, d.currency) : null],
    ["Session limit", p ? amount(p.limitAmount, d.currency) : null],
    ["Charged", p ? amount(d.charged, d.currency) : null],
    ["Refunded", p ? amount(p.refunded, d.currency) : null],
    [
      "Second charge",
      p?.rest
        ? `${amount(p.rest.amount, d.currency)}, ${p.rest.status === "succeeded" ? "paid" : p.rest.status === "failed" ? "not paid" : "waiting for Stripe's answer"}${p.rest.refunded ? `, ${amount(p.rest.refunded, d.currency)} refunded` : ""}`
        : null,
    ],
    [
      "Saved card",
      p?.card
        ? p.card.deletedAt
          ? `Deleted ${utc(p.card.deletedAt)}`
          : p.card.deadline
            ? `Kept at most until ${utc(p.card.deadline)}`
            : "Saved"
        : null,
    ],
    [
      "Agreement",
      d.agreement
        ? `${d.agreement.version}, ticked ${utc(d.agreement.agreedAt)}, at most ${amount(d.agreement.maxRest, d.currency)}${d.agreement.text ? `: "${d.agreement.text}"` : ""}`
        : null,
    ],
    [
      "Not charged",
      p?.shortfallAmount
        ? `${amount(p.shortfallAmount, d.currency)}${p.shortfallReason ? `: ${SHORTFALL_TEXT[p.shortfallReason]}` : ""}`
        : null,
    ],
    [
      "Review",
      p?.review
        ? `${REVIEW_TEXT[p.review] ?? p.review}${p.reviewedAt ? " (closed)" : ""}`
        : null,
    ],
    ["Note", p?.error || null],
    ["Email", d.email ?? "none saved"],
    ["Link emails", `${d.linkEmails} of 2`],
    ["Link", LINK[d.link]],
    ["Problem reports", String(d.problemReports)],
  ];
  return (
    <dl className="facts small">
      {rows
        .filter(([, v]) => v !== null && v !== "")
        .map(([k, v]) => (
          <div key={k} style={{ display: "contents" }}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
    </dl>
  );
}

/** One charge and what support can do with it. */
export function ChargePanel({ detail }: { detail: GuestChargeDetail }) {
  const send = useRun();
  const [d, setD] = useState(detail);
  const [answer, setAnswer] = useState<GuestSupportState>({});
  // One ID per stop the admin means: a retry after no answer never asks twice.
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const run = async (
    action: typeof blockGuestAction,
    values: Record<string, string>,
  ) => {
    const r = await send(action, fields({ chargeId: d.commandId, ...values }));
    setAnswer(r);
    if (r.detail) setD(r.detail);
    return r;
  };
  return (
    <section className="card stack" aria-label={`Guest charge ${d.reference}`}>
      <h3>Charge {d.reference}</h3>
      <ChargeFacts d={d} />
      {d.payment && (
        <p className="small">
          <Link href={`/admin/payments?find=${d.payment.id}`}>
            Open its payment
          </Link>{" "}
          for refunds, review and the audit log. To confirm who is asking,
          compare the card&apos;s last 4 digits in the Stripe Dashboard: none
          are stored here.
        </p>
      )}
      <div className="row">
        {d.canStop && (
          <ConfirmButton
            ask="Ask the charger to stop this session?"
            yes="Yes, stop it"
            onConfirm={async () => {
              const r = await run(stopGuestAction, { requestId });
              if (r.code !== "no_answer") setRequestId(crypto.randomUUID());
            }}
          >
            Stop this session
          </ConfirmButton>
        )}
        {d.email && d.link === "on" && (
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => void run(emailGuestAction, { what: "link" })}
          >
            Send the link to the saved address
          </button>
        )}
        {d.email && d.receipt && (
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => void run(emailGuestAction, { what: "receipt" })}
          >
            Send the receipt to the saved address
          </button>
        )}
      </div>
      <h4>Block from guest charging</h4>
      <p className="small muted">
        Accounts are not affected. A block stays until an admin lifts it.
      </p>
      <div className="row">
        {d.subjects.map((s) =>
          s.block ? (
            <span key={s.kind} className="small">
              {KIND[s.kind]} blocked ({s.block.reason})
            </span>
          ) : (
            <ConfirmButton
              key={s.kind}
              ask={`Block this ${KIND[s.kind].toLowerCase()}?`}
              yes="Yes, block"
              onConfirm={() => run(blockGuestAction, { kind: s.kind })}
            >
              Block the {KIND[s.kind].toLowerCase()}
            </ConfirmButton>
          ),
        )}
      </div>
      <Result state={answer} />
    </section>
  );
}

export function ChargeRows({
  rows,
  open,
  onOpen,
}: {
  rows: GuestChargeRow[];
  open: string | null;
  onOpen: (id: string) => void;
}) {
  if (!rows.length) return null;
  return (
    <div className="card tablecard">
      <table className="data">
        <caption className="sr">Guest charges found, newest first</caption>
        <thead>
          <tr>
            <th scope="col">Reference and place</th>
            <th scope="col">Made</th>
            <th scope="col">Charger</th>
            <th scope="col" className="num">
              Hold
            </th>
            <th scope="col" className="num">
              Charged
            </th>
            <th scope="col">State</th>
            <th scope="col">
              <span className="sr">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.commandId}>
              <th scope="row" className="c-main">
                <span className="mono">{r.reference}</span>
                <span className="sub">{r.place}</span>
              </th>
              <td className="c-kv" data-l="Made">
                {utc(r.createdAt)}
              </td>
              <td className="c-kv" data-l="Charger">
                <span className="mono">{r.evse}</span>
              </td>
              <td className="c-kv num" data-l="Hold">
                {amount(r.hold, r.currency)}
              </td>
              <td className="c-big num">{amount(r.charged, r.currency)}</td>
              <td className="c-kv" data-l="State">
                start {r.commandStatus ?? "unknown"}, payment{" "}
                {r.paymentStatus ?? "none"}
              </td>
              <td className="c-wide">
                <button
                  className="btn ghost sm"
                  type="button"
                  aria-expanded={open === r.commandId}
                  onClick={() => onOpen(r.commandId)}
                >
                  {open === r.commandId ? "Close" : "Open"}
                  <span className="sr"> charge {r.reference}</span>
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Find({ charge }: { charge?: string }) {
  const { signedIn } = useAdmin();
  const search = useAction(findGuestChargesAction);
  const detail = useAction(guestChargeAction);
  const [open, setOpen] = useState<string | null>(charge ?? null);
  const { run } = detail;
  useEffect(() => {
    if (signedIn && charge) void run(fields({ chargeId: charge }));
  }, [signedIn, charge, run]);
  const found = detail.state.detail;
  return (
    <section className="stack" aria-labelledby="find-guest-h">
      <h2 id="find-guest-h">Find a guest charge</h2>
      <ActionForm
        className="card form"
        onSend={async (form) => {
          setOpen(null);
          detail.reset();
          await search.run(form);
        }}
      >
        <div className="field">
          <label htmlFor="guest-ref">Reference</label>
          <input
            id="guest-ref"
            name="reference"
            maxLength={80}
            autoComplete="off"
            aria-describedby="guest-ref-hint"
          />
          <span className="hint" id="guest-ref-hint">
            The reference the guest sees (3F9A-2C71), a charge or payment ID, or
            a guest reference. Without it, give the day.
          </span>
        </div>
        <div className="field">
          <label htmlFor="guest-day">Day (UTC)</label>
          <input id="guest-day" name="day" type="date" />
        </div>
        <div className="field">
          <label htmlFor="guest-charger">Charger ID or place</label>
          <input
            id="guest-charger"
            name="charger"
            maxLength={80}
            autoComplete="off"
          />
        </div>
        <div>
          <button className="btn" type="submit">
            Find charges
          </button>
        </div>
      </ActionForm>
      {search.state.ok === false && <Result state={search.state} />}
      {search.state.ok && (
        <p className="muted small" role="status">
          {search.state.message}
        </p>
      )}
      <ChargeRows
        rows={search.state.rows ?? []}
        open={open}
        onOpen={(id) => {
          if (open === id) {
            setOpen(null);
            detail.reset();
            return;
          }
          setOpen(id);
          void detail.run(fields({ chargeId: id }));
        }}
      />
      {open && detail.state.ok === false && !found && (
        <Result state={detail.state} />
      )}
      {open && found?.commandId === open && (
        <ChargePanel key={found.commandId} detail={found} />
      )}
    </section>
  );
}

export function BlockList({
  blocks,
  onLift,
}: {
  blocks: GuestBlockRow[];
  onLift: (id: string) => Promise<unknown>;
}) {
  return (
    <ul className="stack tight">
      {blocks.map((b) => (
        <li key={b.id} className="card row between">
          <span className="small">
            <strong>{KIND[b.kind]}</strong>: {b.reason}, by {b.actor} at{" "}
            {utc(b.createdAt)}
            {b.reviewDue && ". In force for 12 months: review it."}
            {b.paymentId && (
              <>
                {" "}
                <Link href={`/admin/payments?find=${b.paymentId}`}>
                  Payment
                </Link>
              </>
            )}
          </span>
          <ConfirmButton
            ask="Lift this block?"
            yes="Yes, lift it"
            onConfirm={() => onLift(b.id)}
          >
            Lift the block
          </ConfirmButton>
        </li>
      ))}
    </ul>
  );
}

function Blocks() {
  const list = useList(guestBlocksAction);
  const send = useRun();
  const [answer, setAnswer] = useState<GuestSupportState>({});
  const blocks = answer.blocks ?? list.state.blocks ?? [];
  return (
    <section className="stack" aria-labelledby="blocks-h">
      <div className="row between">
        <h2 id="blocks-h">Blocks in force</h2>
        <button
          className="btn ghost sm"
          type="button"
          onClick={() => {
            setAnswer({});
            void list.reload();
          }}
        >
          Refresh
        </button>
      </div>
      {list.done && list.state.ok === false && <Result state={list.state} />}
      {list.done && list.state.ok && !blocks.length && (
        <p className="muted">Nothing is blocked from guest charging.</p>
      )}
      <BlockList
        blocks={blocks}
        onLift={async (id) =>
          setAnswer(await send(liftBlockAction, fields({ blockId: id })))
        }
      />
      <Result state={answer} />
    </section>
  );
}

export function GuestSupport({
  demo,
  charge,
}: {
  demo: boolean;
  charge?: string;
}) {
  return (
    <div className="stack">
      {demo && (
        <p className="muted">
          Demo mode: no card is charged and no email is sent.
        </p>
      )}
      <Find key={charge ?? ""} charge={charge} />
      <Blocks />
    </div>
  );
}
