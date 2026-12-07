"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { formatMinorAmount } from "@/lib/locations/pricing";
import type { SettlementMode } from "@/lib/guests/store";
import type { GuestSummary } from "@/lib/guests/support";
import { Result, utc } from "../ui/kit";
import { ActionForm } from "../ui/parts";
import { fields, useList, useRun } from "../ui/use-action";
import {
  saveSettingsAction,
  settingsAction,
  type SettingsState,
} from "./actions";
import { MODE_NAMES, MODE_TEXT, SHORTFALL_TEXT } from "./names";

/** The order of the mockup (design/guest-charging/settings.html). */
const ORDER: SettlementMode[] = ["charge_rest", "stop_at_hold", "cover_rest"];

const money = (holds: GuestSummary["holds"], times: number): string =>
  holds.length
    ? holds
        .map((h) => formatMinorAmount(h.amount * times, h.currency))
        .join(", ")
    : `${times} times the hold`;

/** The session limit with what it puts at stake. */
export function LimitStakes({
  holds,
  multiple,
}: {
  holds: GuestSummary["holds"];
  multiple: number;
}) {
  const valid = Number.isInteger(multiple) && multiple >= 2 && multiple <= 5;
  if (!valid) return <p className="small muted">A whole number from 2 to 5.</p>;
  return (
    <>
      <dl className="facts small">
        <dt>The limit</dt>
        <dd>{money(holds, multiple)}</dd>
        <dt>A guest pays at most</dt>
        <dd>
          {money(holds, multiple)} in Charge the rest, {money(holds, 1)} in the
          other modes
        </dd>
        <dt>You bear, per session</dt>
        <dd>Up to about {money(holds, multiple - 1)}, in any mode</dd>
      </dl>
      <p className="small muted">
        You bear it when a second charge is refused, in Cover the rest, and in
        Stop at the hold when the stop comes too late. A stop is a request: what
        a bill is above {money(holds, multiple)} is yours as well.
      </p>
    </>
  );
}

/**
 * The form: the mode, the limit and the save. While none is saved, Charge the rest is
 * preselected where it can be chosen (Amendment 1, A3); nothing takes effect until the
 * operator saves.
 */
export function SettingsForm({
  summary,
  confirm,
  onSend,
  onCancel,
}: {
  summary: GuestSummary;
  confirm?: SettingsState["confirm"];
  onSend: (form: FormData) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const id = useId();
  const saved = summary.settings.settlementMode;
  const [mode, setMode] = useState<string>(
    saved ??
      (summary.options.find((o) => o.mode === "charge_rest")?.available
        ? "charge_rest"
        : ""),
  );
  const [multiple, setMultiple] = useState(
    String(summary.settings.limitMultiple),
  );
  // The question stands only for the mode and the limit it was asked about.
  const asked =
    confirm && confirm.mode === mode && confirm.limitMultiple === multiple
      ? confirm
      : undefined;
  return (
    <ActionForm className="card form stack" onSend={onSend}>
      <input type="hidden" name="rev" value={summary.settings.rev} />
      <fieldset className="plain stack tight">
        <legend>Settlement mode</legend>
        <p className="small muted">
          What happens when a guest&apos;s session costs more than the hold. A
          change applies to charges started after you save. A charge keeps the
          mode it started with.
        </p>
        {ORDER.map((m) => {
          const option = summary.options.find((o) => o.mode === m)!;
          return (
            <div key={m} className="stack tight">
              <label className="check">
                <input
                  type="radio"
                  name="mode"
                  value={m}
                  checked={mode === m}
                  disabled={!option.available}
                  onChange={() => setMode(m)}
                  aria-describedby={`${id}-${m}`}
                />
                <span>
                  <strong>{MODE_NAMES[m]}</strong>
                  {saved === m && " (in use)"}
                </span>
              </label>
              <p className="small muted" id={`${id}-${m}`}>
                {option.available ? MODE_TEXT[m] : option.note}
                {option.available && option.note && <> {option.note}</>}
              </p>
            </div>
          );
        })}
      </fieldset>
      <div className="field">
        <label htmlFor={`${id}-multiple`}>Session limit, times the hold</label>
        <input
          id={`${id}-multiple`}
          name="limitMultiple"
          inputMode="numeric"
          pattern="[2-5]"
          required
          maxLength={1}
          autoComplete="off"
          value={multiple}
          onChange={(e) => setMultiple(e.target.value)}
          aria-describedby={`${id}-multiple-hint`}
        />
        <span className="hint" id={`${id}-multiple-hint`}>
          A whole number from 2 to 5. In every mode the server asks the charger
          to stop before a guest session&apos;s cost reaches this, and asks any
          guest session to stop after 24 hours.
        </span>
      </div>
      <LimitStakes holds={summary.holds} multiple={Number(multiple)} />
      {asked ? (
        <div className="msg wait" role="alert">
          <p className="t">
            <span>Change to {MODE_NAMES[asked.mode as SettlementMode]}?</span>
          </p>
          <p>{asked.text}</p>
          <div className="row">
            <button
              className="btn sm"
              type="submit"
              name="confirmed"
              value={asked.mode}
            >
              Change the mode
            </button>
            <button className="btn ghost sm" type="button" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button className="btn" type="submit" disabled={!mode}>
            Save
          </button>
        </div>
      )}
    </ActionForm>
  );
}

/** The running cost by operator, the last 30 days and what is set elsewhere. */
export function SettingsFigures({
  summary,
  peers,
}: {
  summary: GuestSummary;
  peers: Record<string, string>;
}) {
  const { month, running, settings, holds } = summary;
  const silent = running.filter((r) => r.reported === 0);
  return (
    <>
      <section className="card stack tight" aria-labelledby="running-h">
        <h2 id="running-h">Running cost</h2>
        {running.length ? (
          <dl className="facts small">
            {running.map((r) => (
              <div
                key={`${r.peerId}-${r.countryCode}-${r.partyId}`}
                style={{ display: "contents" }}
              >
                <dt>
                  {r.countryCode}-{r.partyId} at {peers[r.peerId] ?? r.peerId}
                </dt>
                <dd>
                  {r.reported} of {r.sessions} sessions
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="small">No session in the last 30 days.</p>
        )}
        <p className="small muted">
          Sessions of the last 30 days whose updates carried a cost before the
          bill, by operator. Stop at the hold depends on it.
        </p>
        {silent.length > 0 && (
          <p className="small" role="note">
            No running cost from{" "}
            {silent.map((r) => `${r.countryCode}-${r.partyId}`).join(", ")}.
            Under Stop at the hold, charges there are stopped on this
            server&apos;s estimate of the cost. You bear what the estimate
            misses.
          </p>
        )}
      </section>
      <section className="card stack tight" aria-labelledby="month-h">
        <h2 id="month-h">Last 30 days</h2>
        <dl className="facts small">
          <dt>Guest charges</dt>
          <dd>
            {month.capped ? "at least " : ""}
            {month.charges}
          </dd>
          <dt>Cost more than the hold</dt>
          <dd>
            {month.aboveHold}
            {month.charges > 0 &&
              ` (${Math.round((month.aboveHold / month.charges) * 100)}%)`}
          </dd>
          <dt>Charged as a second charge</dt>
          <dd>
            {month.rest.length
              ? month.rest
                  .map(
                    (r) =>
                      `${formatMinorAmount(r.amount, r.currency)} (${r.payments})`,
                  )
                  .join(", ")
              : "nothing"}
          </dd>
          <dt>Borne by you</dt>
          <dd>
            {month.borne.length
              ? month.borne.map((b) => (
                  <span
                    key={`${b.currency}-${b.reason}`}
                    style={{ display: "block" }}
                  >
                    {formatMinorAmount(b.amount, b.currency)},{" "}
                    {SHORTFALL_TEXT[b.reason].toLowerCase()} ({b.payments})
                  </span>
                ))
              : "nothing"}
          </dd>
        </dl>
        <p className="small muted">
          If many charges cost more than the hold, raise the hold (
          <code>HOLD_AMOUNTS</code>).
        </p>
        <p>
          <Link href="/admin/payments?borne=1">Open these payments</Link>
        </p>
      </section>
      <section className="card stack tight" aria-labelledby="elsewhere-h">
        <h2 id="elsewhere-h">Set elsewhere</h2>
        <dl className="facts small">
          <dt>Guest charging</dt>
          <dd>
            {!summary.guestCharging
              ? "Off"
              : settings.settlementMode
                ? "On"
                : "Off until a mode is saved"}
          </dd>
          <dt>Hold</dt>
          <dd>{holds.length ? money(holds, 1) : "not set"}</dd>
        </dl>
        <p className="small muted">
          Set by <code>GUEST_CHARGING</code> and <code>HOLD_AMOUNTS</code> where
          the server is deployed.
        </p>
        {settings.savedAt && (
          <p className="small muted">
            Last saved {utc(settings.savedAt)} by {settings.savedBy}.
          </p>
        )}
      </section>
    </>
  );
}

export function SettingsAdmin({ demo }: { demo: boolean }) {
  const list = useList(settingsAction);
  const send = useRun();
  const [answer, setAnswer] = useState<SettingsState>({});
  // What the last successful save read. A later answer without figures (the question
  // before a change, a refusal) must not bring back what the page first read.
  const [newer, setNewer] = useState<SettingsState>();
  const summary = newer?.summary ?? list.state.summary;
  const peers = newer?.peers ?? list.state.peers ?? {};
  return (
    <div className="stack">
      {demo && (
        <p className="muted">
          Demo mode: the setting lasts as long as this server runs.
        </p>
      )}
      {list.loading && (
        <p className="muted" role="status">
          Loading…
        </p>
      )}
      {list.done && list.state.ok === false && <Result state={list.state} />}
      {summary && !summary.settings.settlementMode && (
        <div className="msg wait" role="note">
          <p className="t">
            <span>Choose a settlement mode to finish</span>
          </p>
          <p>
            Guest charging stays off until a mode is saved here, even with{" "}
            <code>GUEST_CHARGING</code> on.
          </p>
        </div>
      )}
      {summary && (
        <>
          <SettingsForm
            // A save raises the revision: the form then starts from what is saved.
            key={summary.settings.rev}
            summary={summary}
            confirm={answer.confirm}
            onCancel={() => setAnswer({})}
            onSend={async (form) => {
              const r = await send(saveSettingsAction, form);
              setAnswer(r);
              if (r.summary) setNewer(r);
              return r;
            }}
          />
          <Result state={answer} />
          {answer.ok === false && (
            <div>
              <button
                className="btn ghost sm"
                type="button"
                onClick={() => {
                  setAnswer({});
                  setNewer(undefined);
                  void list.run(fields({}));
                }}
              >
                Read what is saved
              </button>
            </div>
          )}
          <SettingsFigures summary={summary} peers={peers} />
        </>
      )}
    </div>
  );
}
