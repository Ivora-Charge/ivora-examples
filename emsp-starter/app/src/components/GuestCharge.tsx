import { router } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, StyleSheet, Text, View } from "react-native";
import { i18n, t } from "../i18n";
import { ApiError } from "../lib/api";
import { problemText, stopText } from "../lib/charge-words";
import { pollGuard } from "../lib/poll-guard";
import { oneRequest, secondsSince } from "../lib/charging";
import { config, isOfflineDemo } from "../lib/config";
import {
  cardSecondsLeft,
  endKind,
  holdPlaced,
  receiptMoney,
  restOpen,
  settled,
  stageOf,
  type DemoCardAction,
  type GuestReceipt,
  type GuestSession,
} from "../lib/guest";
import {
  cancelGuestCardStep,
  confirmGuestCardStep,
  demoGuestCardStep,
  emailGuestReceipt,
  getGuestCharge,
  getGuestReceipt,
  getGuestSession,
  startGuestCharge,
  stopGuestCharge,
} from "../lib/guest-api";
import { openCardStep } from "../lib/guest-card";
import { forgetEmail, forgetStart, recallStart } from "../lib/guest-pending";
import {
  currencyName,
  endText,
  holdNote,
  phaseText,
  receiptNotes,
} from "../lib/guest-words";
import { fontSize, radius, space, type, useScale, useTheme } from "../theme";
import { Button } from "./Controls";
import { KeepLink } from "./KeepLink";
import { LiveReadout } from "./LiveReadout";
import { Card, Notice, Page } from "./Page";
import { ReceiptDetails } from "./ReceiptDetails";

/** How often the page asks the server while the charge is not settled. */
const POLL_MS = 3000;

type Problem = "notFound" | "gone" | "expired" | "load";

/**
 * One guest charge, from the card page to the receipt, at `/c/<charge id>` (README,
 * "The session page and finding it again"). It asks the server every three seconds
 * while the charge runs; the card step's result, the start, the live figures, the stop
 * and the receipt all arrive here. `link` is the token of a charge link, from the
 * address's fragment: the holder of a link may follow, stop and read the receipt of
 * this one charge, nothing else.
 */
export function GuestCharge({
  id,
  link,
  returned,
  onReturnSeen,
}: {
  id: string;
  link: string | null;
  /** `return` after Stripe's page or the sheet said it was done; `back` after "back". */
  returned?: string;
  /** Takes the return marker off the address, so a reload does not ask again. */
  onReturnSeen: () => void;
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const [session, setSession] = useState<GuestSession | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [checking, setChecking] = useState(returned === "return");
  const [note, setNote] = useState<{
    kind: "info" | "error";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState("");
  const [receipt, setReceipt] = useState<GuestReceipt | null>(null);
  const [mail, setMail] = useState<{
    kind: "success" | "info" | "error";
    text: string;
  } | null>(null);
  const [now, setNow] = useState(Date.now());
  const stopRequest = useState(oneRequest)[0];
  const asked = useRef(false);
  // Drops a poll's answer that a stop or card step overlapped, or a newer poll has passed.
  const guard = useState(pollGuard)[0];

  const refresh = useCallback(async () => {
    const poll = guard.begin();
    try {
      let s = await getGuestSession(id, link);
      // The card page's own reading: it also ends a demo card page past its time.
      if (s.charge.state === "card_step" && !link)
        s = { ...s, charge: await getGuestCharge(id) };
      if (!poll.accept()) return;
      setSession(s);
      setProblem(null);
      if (s.session && !s.session.open) setStopping(false);
    } catch (e) {
      // A failed answer is also the newest: an older ok poll must not land after it.
      if (!poll.accept()) return;
      setProblem(
        e instanceof ApiError && e.code === "http_410"
          ? "expired"
          : e instanceof ApiError && e.code === "not_found"
            ? link
              ? "gone"
              : "notFound"
            : "load",
      );
    }
    setNow(Date.now());
  }, [guard, id, link]);

  // Back from the card step: ask the server whether the hold is there. The webhook and
  // the sweep back this up, so a late or failed answer changes nothing.
  const confirm = useCallback(async () => {
    setChecking(true);
    try {
      await guard.write(() => confirmGuestCardStep(id));
    } catch {
      // The next poll shows what the server knows.
    }
    await refresh();
  }, [guard, id, refresh]);

  useEffect(() => {
    if (returned && !asked.current) {
      asked.current = true;
      onReturnSeen();
      if (returned === "return") void confirm();
    }
  }, [returned, onReturnSeen, confirm]);

  // A receipt is read again while its second charge (Charge the rest) is still on its
  // way, or is behind what the payment now says, so the page ends on both charges.
  const payRest = session?.payment?.charges?.rest?.status ?? null;
  const receiptRest = receipt?.charges?.rest?.status ?? null;
  const restWaits =
    !!receipt?.charges &&
    (receiptRest === "pending" ||
      payRest !== receiptRest ||
      restOpen(session?.payment ?? null));
  const final =
    problem === "notFound" ||
    problem === "gone" ||
    problem === "expired" ||
    (session !== null &&
      settled(session) &&
      !restOpen(session.payment) &&
      (!session.receipt || (!!receipt && !restWaits)));
  useEffect(() => {
    void refresh();
    if (final) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, final]);

  // The receipt, once the operator's bill is in.
  const hasReceipt = session?.receipt === true;
  useEffect(() => {
    if (!hasReceipt || (receipt && !restWaits)) return;
    let live = true;
    getGuestReceipt(id, link).then(
      (r) => live && setReceipt(r),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [hasReceipt, receipt, restWaits, id, link, now]);

  // The start is confirmed (or over): the typed email has no further use here.
  const chargeState = session?.charge.state;
  useEffect(() => {
    if (chargeState && chargeState !== "card_step") forgetEmail(id);
  }, [chargeState, id]);

  const stage = session ? stageOf(session.charge, session, checking) : null;
  // A second's tick while the card page counts down.
  useEffect(() => {
    if (stage !== "card" && stage !== "checking") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stage]);

  const small = [type.body, { color: c.muted, fontSize: fs(fontSize.sm) }];
  const medium = [type.body, { color: c.text, fontSize: fs(fontSize.sm + 1) }];

  if (problem && !session)
    return (
      <Page title={t("charge.title")} testID="guest-charge">
        <Notice
          kind={problem === "load" ? "info" : "error"}
          testID="guest-problem"
        >
          {problem === "expired"
            ? t("guest.linkExpired")
            : problem === "gone"
              ? t("guest.linkGone")
              : problem === "notFound"
                ? t("guest.notFound")
                : t("guest.loadError")}
        </Notice>
        {problem !== "load" && (
          <Button
            label={t("charge.done")}
            variant="secondary"
            onPress={() => router.dismissTo("/charging")}
          />
        )}
      </Page>
    );

  if (!session || !stage)
    return (
      <Page title={t("charge.title")} testID="guest-charge">
        <Text role="status" style={small}>
          {t("common.loading")}
        </Text>
      </Page>
    );

  const { charge, payment: pay } = session;
  const device = session.via === "device";
  const place = session.place;
  const hold = charge.payment;
  const currency = pay?.currency ?? hold?.currency ?? "EUR";
  const money = (minor: number) => i18n.minor(minor, currency);
  const demoCard = session.demo || isOfflineDemo();
  const ended = stage === "ended" ? endKind(charge) : null;

  const step = async (fn: () => Promise<unknown>, key: string) => {
    setBusy(key);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote({
        kind: "error",
        text:
          e instanceof ApiError && e.code === "unreachable"
            ? t("common.unreachable")
            : t("guest.refuse.failed"),
      });
    } finally {
      setBusy(null);
    }
  };

  const demoPress = (action: DemoCardAction) =>
    step(async () => {
      const res = await guard.write(() => demoGuestCardStep(id, action));
      if (res.bank) setNote({ kind: "info", text: t("guest.card.bankNote") });
      if (action === "leave") return router.dismissTo("/charging");
      setChecking(false);
      await refresh();
    }, action);

  const backToCard = () =>
    step(async () => {
      const again = recallStart(id);
      if (!again)
        return setNote({ kind: "info", text: t("guest.card.noReturn") });
      const res = await guard.write(() => startGuestCharge(again));
      if (!res.cardStep) return refresh();
      const out = await openCardStep(
        res.cardStep,
        {
          amount: hold?.holdAmount ?? 0,
          currency,
        },
        id,
      );
      if (out === "paid") await confirm();
      else if (out === "failed")
        setNote({ kind: "error", text: t("guest.card.sheetFailed") });
    }, "back");

  const cancel = () =>
    step(async () => {
      await guard.write(() => cancelGuestCardStep(id));
      forgetStart(id);
      setChecking(false);
      await refresh();
    }, "cancel");

  const stop = async () => {
    setStopError("");
    setStopping(true);
    try {
      const failed = (r: { command: { pending: boolean; status: string } }) =>
        !r.command.pending && r.command.status !== "succeeded";
      const res = await guard.write(() =>
        stopRequest.send(
          (requestId) => stopGuestCharge(id, requestId, link),
          failed,
        ),
      );
      if (failed(res)) {
        setStopping(false);
        setStopError(t("charge.stopFailed"));
      }
      await refresh();
    } catch (e) {
      setStopping(false);
      setStopError(
        e instanceof ApiError && e.code === "http_409"
          ? t("charge.stopTooSoon")
          : e instanceof ApiError && e.code === "unreachable"
            ? t("common.unreachable")
            : t("charge.stopFailed"),
      );
    }
  };

  const sendReceipt = async () => {
    setBusy("receipt");
    setMail(null);
    try {
      const res = await emailGuestReceipt(id, link);
      setMail(
        res.demo
          ? { kind: "info", text: t("receipt.emailDemo") }
          : { kind: "success", text: t("receipt.emailed") },
      );
    } catch (e) {
      setMail({
        kind: "error",
        text:
          e instanceof ApiError && e.detail === "no_email"
            ? t("guest.receipt.emailNone")
            : e instanceof ApiError && e.code === "rate_limited"
              ? t("receipt.emailLimited")
              : e instanceof ApiError && e.code === "http_503"
                ? t("receipt.emailOff")
                : t("receipt.emailFailed"),
      });
    } finally {
      setBusy(null);
    }
  };

  const s = session.session;
  const seconds = s
    ? s.endedAt
      ? secondsSince(s.startedAt, Date.parse(s.endedAt))
      : secondsSince(s.startedAt, now)
    : 0;
  const big = [type.heading, { color: c.text, fontSize: fs(fontSize.xxl) }];
  const over = stage === "finished" || stage === "ended";
  const why =
    pay &&
    stopText(session.stop.requested ?? pay.stopCode, {
      minor: pay.authorizedAmount || pay.holdAmount,
      currency,
    });
  const title =
    stopping && stage === "charging"
      ? t("guest.phase.stopping")
      : phaseText(stage);
  const left = cardSecondsLeft(charge.cardStepEndsAt, now);

  return (
    <Page title={title} testID="guest-charge">
      {!device && (
        <Notice kind="info" testID="guest-linked">
          {t("guest.linked")}
        </Notice>
      )}
      {session.demo && (
        <Notice kind="info" testID="guest-demo-note">
          {t("guest.demoNotice")}
        </Notice>
      )}

      <Card
        title={place?.name ?? t("charge.title")}
        icon="bolt"
        testID="guest-place"
      >
        {place && (
          <Text style={small}>
            {[place.address, place.city].filter(Boolean).join(", ")}
          </Text>
        )}
        {charge.reference && (
          <Text
            style={[
              type.mono,
              { color: c.muted, fontSize: fs(fontSize.xs + 1) },
            ]}
            selectable
            testID="guest-reference"
          >
            {t("receipt.reference", { id: charge.reference })}
          </Text>
        )}
      </Card>

      {(stage === "card" || stage === "checking") && (
        <Card
          title={t("guest.card.title")}
          icon="card"
          testID="guest-card-step"
        >
          {stage === "checking" ? (
            <>
              <Notice
                kind="info"
                title={t("guest.card.checking")}
                testID="guest-checking"
              >
                {t("guest.card.checkingBody")}
              </Notice>
            </>
          ) : (
            <Text style={medium} testID="guest-waiting">
              {t("guest.card.waiting")}
            </Text>
          )}
          {hold && (
            <Text style={medium} testID="guest-hold-line">
              {t("guest.hold", {
                amount: money(hold.holdAmount),
                currency: currencyName(currency),
                code: currency,
              })}
            </Text>
          )}
          <Text style={small} testID="guest-time-left">
            {t("guest.card.left", { time: i18n.duration(left) })}
          </Text>
          {charge.declines > 0 && (
            <Notice kind="warning" testID="guest-declines">
              {t("guest.card.declinedOnce", {
                n: i18n.number(charge.declines),
              })}
            </Notice>
          )}
          {demoCard && device && (
            <View style={styles.gap} testID="guest-demo-card">
              <Text
                style={[
                  type.strong,
                  { color: c.text, fontSize: fs(fontSize.md) },
                ]}
              >
                {t("guest.card.demoTitle")}
              </Text>
              <Text style={small}>{t("guest.card.demoBody")}</Text>
              <View style={styles.row}>
                {(
                  [
                    ["approve", t("guest.card.approve")],
                    ["decline", t("guest.card.decline")],
                    ["bank", t("guest.card.bank")],
                    ["leave", t("guest.card.leave")],
                  ] as [DemoCardAction, string][]
                ).map(([action, label]) => (
                  <Button
                    key={action}
                    label={label}
                    variant={action === "approve" ? "primary" : "secondary"}
                    busy={busy === action}
                    onPress={() => void demoPress(action)}
                    style={styles.flex}
                    testID={`demo-${action}`}
                  />
                ))}
              </View>
            </View>
          )}
          {note && (
            <Notice kind={note.kind} testID="guest-note">
              {note.text}
            </Notice>
          )}
          {device && (
            <View style={styles.gap}>
              {!demoCard && (
                <Button
                  label={t("guest.card.back")}
                  icon="card"
                  busy={busy === "back"}
                  onPress={() => void backToCard()}
                  testID="guest-back-to-card"
                />
              )}
              <Button
                label={t("guest.card.cancel")}
                variant="secondary"
                busy={busy === "cancel"}
                onPress={() => void cancel()}
                testID="guest-cancel"
              />
              <Text style={small}>{t("guest.card.cancelHint")}</Text>
            </View>
          )}
        </Card>
      )}

      {stage === "starting" && (
        <Notice
          kind="info"
          title={t("guest.phase.starting")}
          testID="guest-starting"
        >
          {t("guest.starting")}
        </Notice>
      )}
      {stage === "plugin" && (
        <Notice
          kind="info"
          title={t("guest.phase.plugin")}
          testID="guest-plugin"
        >
          {t("guest.plugin")}
        </Notice>
      )}

      {ended && (
        <Card
          title={endText(ended.kind).title}
          icon="flag"
          testID="guest-ended"
        >
          <Text style={medium}>{endText(ended.kind).body}</Text>
          {ended.problem && (
            <Notice kind="warning" testID="guest-ended-problem">
              {problemText(ended.problem)}
            </Notice>
          )}
          {device && (
            <View style={styles.gap}>
              <Button
                label={t("guest.end.again")}
                icon="bolt"
                onPress={() => {
                  const again = recallStart(id);
                  router.replace(
                    again
                      ? {
                          pathname: "/charge/[id]",
                          params: { id: again.locationId, evse: again.evseUid },
                        }
                      : "/",
                  );
                }}
                testID="guest-try-again"
              />
              {place && ended.kind !== "cancelled" && (
                <Button
                  label={t("guest.end.report")}
                  icon="flag"
                  variant="secondary"
                  onPress={() =>
                    router.push({
                      pathname: "/report",
                      params: { location: place.id, charge: id },
                    })
                  }
                  testID="guest-report"
                />
              )}
            </View>
          )}
        </Card>
      )}

      {(stage === "charging" || stage === "finished") && (
        <Card title={t("charge.title")} icon="bolt" testID="guest-session">
          <View style={styles.numbers}>
            <View style={styles.number}>
              <Text style={big} testID="live-kwh">
                {i18n.kwh(s?.kwh ?? 0)}
              </Text>
              <Text style={small}>{t("charge.energy")}</Text>
            </View>
            <View style={styles.number}>
              <Text style={big} testID="live-time">
                {i18n.duration(seconds)}
              </Text>
              <Text style={small}>{t("charge.time")}</Text>
            </View>
            <View style={styles.number}>
              <Text style={big} testID="live-cost">
                {session.cost ? money(session.cost.amount) : "–"}
              </Text>
              <Text style={small} testID="live-cost-label">
                {!session.cost
                  ? t("charge.costUnknown")
                  : over
                    ? t("charge.costFinal")
                    : session.cost.reported
                      ? t("charge.costSoFar")
                      : t("guest.costEstimate")}
              </Text>
            </View>
          </View>
          {stage === "charging" && (
            <LiveReadout live={session.live} now={now} />
          )}
          {pay && !over && (
            <Text
              style={holdNote(pay, session.cost).above ? medium : small}
              testID="guest-hold-note"
            >
              {holdNote(pay, session.cost).text}
            </Text>
          )}
          {why && (
            <Notice
              kind="warning"
              title={t("charge.stoppedTitle")}
              testID="live-stopped-reason"
            >
              {why}
            </Notice>
          )}
          {stopping && stage === "charging" && (
            <Text role="status" style={small}>
              {t("guest.stopped")}
            </Text>
          )}
          {stopError ? (
            <Notice kind="error" testID="live-stop-error">
              {stopError}
            </Notice>
          ) : null}
          {stage === "charging" && (
            <Button
              label={t("charge.stop")}
              icon="stop"
              busy={stopping}
              onPress={() => void stop()}
              testID="live-stop"
            />
          )}
          {stage === "finished" && !receipt && (
            <Notice kind="success" testID="live-finished">
              {t("guest.waitBill")}
            </Notice>
          )}
        </Card>
      )}

      {device &&
        stage !== "card" &&
        stage !== "checking" &&
        holdPlaced(hold) && <KeepLink chargeId={id} />}

      {receipt && (
        <>
          <Notice kind="info">{t("guest.receipt.note")}</Notice>
          <ReceiptDetails
            receipt={receipt}
            guest={{ ...receiptMoney(receipt), ...receiptNotes(receipt) }}
          />
          {receiptNotes(receipt).shortfall ? (
            <Notice kind="warning" testID="guest-above-hold">
              {receiptNotes(receipt).shortfall}
            </Notice>
          ) : null}
          {mail && (
            <Notice kind={mail.kind} testID="receipt-email-result">
              {mail.text}
            </Notice>
          )}
          <Button
            label={t("guest.receipt.emailTo")}
            icon="mail"
            variant="secondary"
            busy={busy === "receipt"}
            onPress={() => void sendReceipt()}
            testID="receipt-email"
          />
        </>
      )}

      {device && stage === "finished" && (
        <Card title={t("guest.lost.title")} icon="user" testID="guest-lost">
          <Text style={medium}>{t("guest.lost.body")}</Text>
          {config.supportEmail && (
            <Button
              label={t("guest.lost.contact", { address: config.supportEmail })}
              variant="secondary"
              icon="mail"
              onPress={() =>
                void Linking.openURL(`mailto:${config.supportEmail}`)
              }
              testID="guest-support"
            />
          )}
        </Card>
      )}

      {device &&
        place &&
        stage !== "card" &&
        stage !== "checking" &&
        stage !== "ended" && (
          <Button
            label={t("report.open")}
            icon="flag"
            variant="secondary"
            onPress={() =>
              router.push({
                pathname: "/report",
                params: { location: place.id, charge: id },
              })
            }
            testID="guest-report"
          />
        )}
      {over && (
        <Button
          label={t("charge.done")}
          variant="secondary"
          onPress={() => router.dismissTo("/charging")}
          testID="live-done"
        />
      )}
    </Page>
  );
}

const styles = StyleSheet.create({
  gap: { gap: space.sm + 4 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: space.sm + 4 },
  flex: { flexGrow: 1, flexBasis: 120 },
  numbers: { flexDirection: "row", flexWrap: "wrap", gap: space.lg },
  number: { minWidth: 120, flexGrow: 1, gap: space.xs },
  box: { borderRadius: radius.md },
});
