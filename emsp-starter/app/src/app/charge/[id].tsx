import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AddCard, addCardHere } from "../../components/AddCard";
import { useAuth } from "../../components/AuthProvider";
import { useGuestCharging } from "../../components/StatusProvider";
import { GuestAction, GuestTerms } from "../../components/GuestPay";
import { Choice, ChoiceGroup } from "../../components/Choice";
import { EvseIdText } from "../../components/ChargerList";
import { Button } from "../../components/Controls";
import { StatusGlyph } from "../../components/Icon";
import { Card, Fact, Notice, Page } from "../../components/Page";
import { i18n, t } from "../../i18n";
import {
  ApiError,
  getCards,
  getLocation,
  getQuote,
  startCharge,
} from "../../lib/api";
import {
  ensureGuest,
  getGuestQuote,
  startGuestCharge,
} from "../../lib/guest-api";
import { openCardStep } from "../../lib/guest-card";
import { rememberStart } from "../../lib/guest-pending";
import {
  agreementFor,
  needsTick,
  refusalOf,
  typedEmail,
  type GuestQuote,
  type Refusal,
} from "../../lib/guest";
import { FINAL_REFUSALS, refusalText } from "../../lib/guest-words";
import { cardReturnNotice, useCardReturn } from "../../lib/card-return";
import { cardStep, withReturnedCard } from "../../lib/card-step";
import { cardLabel, problemText } from "../../lib/charge-words";
import { isOfflineDemo } from "../../lib/config";
import {
  oneRequest,
  startProblem,
  type CardCheckoutResult,
  type Card as SavedCard,
  type Quote,
} from "../../lib/charging";
import { spokenEvseId } from "../../lib/place";
import { present } from "../../lib/present";
import { startPush } from "../../lib/push";
import { evseKind } from "../../lib/status";
import type { LocationDetail } from "../../lib/types";
import { fontSize, space, type, useScale, useTheme } from "../../theme";

const p = present(i18n);

type Load =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; location: LocationDetail; cards: SavedCard[] };

/** A connector the driver can pick: its EVSE, the connector and how it shows. */
type Option = {
  key: string;
  evseUid: string;
  connectorId: string;
  label: string;
  detail: string;
  /** The charger's EVSE ID and what tells it apart (its reference, or our number). */
  evseId: string;
  title: string;
  down: boolean;
  kind: ReturnType<typeof evseKind>;
};

/**
 * Before a start: pick the connector, see its price, the hold on the card and the card,
 * and confirm. The server then holds the card and sends START_SESSION; the app only
 * asks. The request ID is kept until the server answers for sure, so a retry after a
 * lost response replays the same start and never holds the card or starts twice.
 */
export default function ConfirmCharge() {
  const { c } = useTheme();
  const { fs } = useScale();
  const auth = useAuth();
  const { id, evse, base, ids } = useLocalSearchParams<{
    id: string;
    evse?: string;
    /** Chargers before this location's own in the place, for numbering. */
    base?: string;
    /** The place's EVSE IDs, comma-separated, so the bold end matches the list. */
    ids?: string;
  }>();
  const token = auth.token;
  // Signed out on a network that lets a driver charge without an account: the guest's
  // confirm screen, with "Sign in instead" under it (README decision 11).
  const guestOn = useGuestCharging();
  const guest = auth.state === "signedOut" && guestOn;
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [picked, setPicked] = useState<string | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [guestQuote, setGuestQuote] = useState<GuestQuote | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [email, setEmail] = useState("");
  const [emailBad, setEmailBad] = useState(false);
  // Charge the rest: the agreement's box, never ticked for the guest, and whether
  // "Continue to card" was pressed (or the server asked) without it.
  const [agreed, setAgreed] = useState(false);
  const [tickAsked, setTickAsked] = useState(false);
  // Read the quote again, keeping what the server just refused on screen.
  const [quoteRound, setQuoteRound] = useState(0);
  const keepRefusal = useRef(false);
  const [openCharge, setOpenCharge] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What "Add a card" said, in demo mode or when it failed.
  const [cardNote, setCardNote] = useState<{
    kind: "error" | "info";
    text: string;
  } | null>(null);
  // One request ID per start: a double tap or a retry returns the same start.
  const request = useState(oneRequest)[0];
  // The card a return from Stripe's page saved, over any list read before it.
  const returned = useRef<CardCheckoutResult | null>(null);

  useEffect(() => {
    if (!token && !guest) return;
    let live = true;
    Promise.all([
      getLocation(id),
      token ? getCards(token) : Promise.resolve([] as SavedCard[]),
    ]).then(
      ([location, cards]) =>
        live &&
        setLoad({
          state: "ready",
          location,
          cards: withReturnedCard(cards, returned.current),
        }),
      (e: unknown) =>
        live &&
        setLoad({
          state: "error",
          message:
            e instanceof ApiError && e.code === "not_found"
              ? t("detail.notFound")
              : t("detail.error"),
        }),
    );
    return () => {
      live = false;
    };
  }, [id, token, guest]);

  const options = useMemo<Option[]>(() => {
    if (load.state !== "ready") return [];
    const before = Number(base);
    const known = Number.isInteger(before) && before >= 0;
    return load.location.evses.flatMap((e, at) =>
      e.connectors.map((x) => {
        const kind = evseKind(e.status);
        const price = x.price ? p.detailPrice(x.price) : undefined;
        return {
          key: `${e.uid}/${x.id}`,
          evseUid: e.uid,
          connectorId: x.id,
          label: t("detail.connector", {
            standard: p.connector(x.standard),
            power: i18n.kw(x.max_power_kw),
          }),
          evseId: e.evse_id ?? e.uid,
          // The operator's reference, else our number where the list gave it (see
          // `base`); never a label made to look like the operator's.
          title: e.physical_reference
            ? t("charger.reference", { reference: e.physical_reference })
            : known
              ? t("charger.ordinal", { n: i18n.number(before + at + 1) })
              : "",
          detail: [
            p.status(kind),
            price &&
              [price.amount, ...price.tiers, price.session]
                .filter(Boolean)
                .join(", "),
          ]
            .filter(Boolean)
            .join(" · "),
          down: kind === "down" || e.status === "REMOVED",
          kind,
        };
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, base]);

  // The connector of the scanned EVSE, else the first free one, else the first usable.
  useEffect(() => {
    if (picked || !options.length) return;
    const usable = options.filter((o) => !o.down);
    const first =
      usable.find((o) => o.evseUid === evse) ??
      usable.find((o) => o.kind === "free") ??
      usable[0];
    if (first) setPicked(first.key);
  }, [options, evse, picked]);

  const choice = options.find((o) => o.key === picked);

  // A guest's quote: the price, hold and terms, read before any card page. It is read
  // again when the server says the terms changed; any new quote starts with the
  // agreement's box not ticked, since its text or amounts may differ.
  useEffect(() => {
    if (!guest || !choice) return;
    let live = true;
    setGuestQuote(null);
    setAgreed(false);
    if (keepRefusal.current) keepRefusal.current = false;
    else {
      setRefusal(null);
      setTickAsked(false);
    }
    getGuestQuote(id, choice.evseUid, choice.connectorId).then(
      (q) => live && setGuestQuote(q),
      (e: unknown) => live && setRefusal(refusalOf(e)),
    );
    return () => {
      live = false;
    };
  }, [guest, id, choice?.evseUid, choice?.connectorId, quoteRound]);

  useEffect(() => {
    if (!token || !choice) return;
    let live = true;
    setQuote(null);
    getQuote(token, id, choice.evseUid, choice.connectorId).then(
      (q) => live && setQuote(q),
      () => live && setQuote(null),
    );
    return () => {
      live = false;
    };
  }, [token, id, choice?.evseUid, choice?.connectorId]);

  // Back from Stripe's page (the web build): the cards again, with the new one.
  const back = useCardReturn(token, (result) => {
    returned.current = result;
    const update = (cards: SavedCard[]) =>
      setLoad((l) =>
        l.state === "ready"
          ? { ...l, cards: withReturnedCard(cards, result) }
          : l,
      );
    setLoad((l) =>
      l.state === "ready"
        ? { ...l, cards: withReturnedCard(l.cards, result) }
        : l,
    );
    if (token) getCards(token).then(update, () => {});
  });
  const backNotice = cardReturnNotice(back);

  const start = async (hasCard: boolean) => {
    if (!token || !choice) return;
    if (!hasCard) return router.push("/wallet");
    setBusy(true);
    setError("");
    try {
      // A refused or failed start is over: the next tap is a new request.
      const res = await request.send(
        (requestId) =>
          startCharge(token, {
            requestId,
            locationId: id,
            evseUid: choice.evseUid,
            connectorId: choice.connectorId,
          }),
        (r) => r.state !== "busy" && startProblem(r.command) !== null,
      );
      const problem = res.state === "busy" ? null : startProblem(res.command);
      if (problem) {
        setError(problemText(problem));
        return;
      }
      // Ask for notifications now, when the driver sees why (phones only).
      void startPush(token, { ask: true }).catch(() => {});
      // Back to the tabs already under this screen, on the Charging tab.
      router.dismissTo("/charging");
    } catch (e) {
      // No answer or a server error keeps the request ID (see oneRequest).
      setError(
        e instanceof ApiError
          ? e.code === "unreachable"
            ? t("common.unreachable")
            : e.code === "http_403"
              ? t("start.problem.blocked")
              : e.code === "not_found"
                ? t("detail.notFound")
                : t("start.problem.failed")
          : t("start.problem.failed"),
      );
    } finally {
      setBusy(false);
    }
  };

  /**
   * The first step of a guest start: the card step is opened on Stripe's own surface
   * (a redirect on the web, the PaymentSheet on phones, a labelled stand-in in the
   * demo), and the charge page takes it from there. The request ID is kept until the
   * server answers for sure, so a retry replays the same start.
   */
  const startAsGuest = async () => {
    if (!choice || !guestQuote) return;
    // Charge the rest: nothing is sent before the box is ticked.
    if (needsTick(guestQuote, agreed)) return setTickAsked(true);
    const agreement = agreementFor(guestQuote, agreed);
    // The mode without its agreement (a server that sent none): nothing to agree to.
    if (guestQuote.mode === "charge_rest" && !agreement)
      return setRefusal("failed");
    const typed = typedEmail(email);
    setEmailBad(typed === null);
    if (typed === null) return;
    setBusy(true);
    setError("");
    setRefusal(null);
    setOpenCharge(null);
    let left = false;
    try {
      await ensureGuest();
      const input = {
        locationId: id,
        evseUid: choice.evseUid,
        connectorId: choice.connectorId,
        ...(typed ? { email: typed } : {}),
        mode: guestQuote.mode,
        limitMultiple: guestQuote.limitMultiple,
        ...(agreement ? { agreement } : {}),
      };
      const used = request.id;
      const res = await request.send(
        (requestId) => startGuestCharge({ ...input, requestId }),
        (r) => r.state === "busy",
      );
      if (res.state === "busy") return setOpenCharge(res.charge.id);
      rememberStart(res.charge.id, { ...input, requestId: used });
      const outcome = await openCardStep(
        res.cardStep ?? { kind: "demo" },
        { amount: guestQuote.holdAmount, currency: guestQuote.currency },
        res.charge.id,
      );
      left = outcome === "left";
      if (!left)
        router.replace({
          pathname: "/c/[id]",
          params: {
            id: res.charge.id,
            ...(outcome === "paid" ? { card: "return" } : {}),
          },
        });
    } catch (e) {
      const why = refusalOf(e);
      setRefusal(why);
      // The settings or the agreement's text moved, or the server has no agreement
      // for this start: show the terms as they are now, with the box not ticked.
      if (why === "settings" || why === "agreement") {
        keepRefusal.current = true;
        setTickAsked(why === "agreement");
        setQuoteRound((n) => n + 1);
      }
    } finally {
      // On the web the page is gone once Stripe's has opened: stay busy until then.
      if (!left) setBusy(false);
    }
  };

  if (auth.state === "signedOut" && !guest)
    return (
      <Page title={t("confirm.title")}>
        <Notice kind="info">{t("confirm.signIn")}</Notice>
        <Button
          label={t("detail.signInToCharge")}
          onPress={() => router.push("/account")}
        />
      </Page>
    );

  if (load.state !== "ready")
    return (
      <Page title={t("confirm.title")}>
        {load.state === "loading" ? (
          <Text
            role="status"
            style={[type.body, { color: c.muted, fontSize: fs(fontSize.md) }]}
          >
            {t("common.loading")}
          </Text>
        ) : (
          <Notice kind="error">{load.message}</Notice>
        )}
      </Page>
    );

  const card = load.cards.find((x) => x.isDefault);
  const step = cardStep(load.cards);
  // On the web a driver with no card adds one here; the phone apps do it in Wallet.
  const addHere = step === "add" && addCardHere;
  const walletLabel =
    step === "add" ? t("wallet.addOrChoose") : t("wallet.choose");
  const price = (() => {
    const e = load.location.evses.find((x) => x.uid === choice?.evseUid);
    const x = e?.connectors.find((y) => y.id === choice?.connectorId);
    return x?.price ? p.detailPrice(x.price) : undefined;
  })();

  // The list told the bold end against the whole place; a start from elsewhere only
  // knows this location's own.
  const siblings = [
    ...new Set([
      ...load.location.evses.flatMap((e) => (e.evse_id ? [e.evse_id] : [])),
      ...(ids ? ids.split(",").filter(Boolean) : []),
    ]),
  ];
  return (
    <Page
      title={guest ? t("guest.confirmTitle") : t("confirm.title")}
      testID="confirm-screen"
    >
      <Text
        style={[type.strong, { color: c.text, fontSize: fs(fontSize.lg) }]}
        testID="confirm-place"
      >
        {load.location.name}
      </Text>
      {choice ? (
        // What to compare with the charger in front of the driver.
        <View style={styles.gap} testID="confirm-charger">
          <Text
            style={[
              type.body,
              { color: c.muted, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {t("confirm.chargerCheck")}
          </Text>
          {choice.title ? (
            <Text
              style={[
                type.strong,
                { color: c.text, fontSize: fs(fontSize.md) },
              ]}
              testID="confirm-charger-title"
            >
              {choice.title}
            </Text>
          ) : null}
          <EvseIdText
            id={choice.evseId}
            siblings={siblings}
            size={fs(fontSize.md)}
            color={c.muted}
            emphasis={c.text}
          />
        </View>
      ) : null}
      <Card title={t("confirm.connector")} icon="plug">
        <ChoiceGroup label={t("confirm.connector")}>
          {options.map((o) => (
            <Choice
              key={o.key}
              label={o.label}
              detail={[o.title, o.detail].filter(Boolean).join(" · ")}
              spoken={[o.title, spokenEvseId(o.evseId), o.detail]
                .filter(Boolean)
                .join(" · ")}
              extra={
                <EvseIdText
                  id={o.evseId}
                  siblings={siblings}
                  size={fs(fontSize.sm)}
                  color={c.muted}
                  emphasis={c.text}
                />
              }
              selected={o.key === picked}
              disabled={o.down}
              onPress={() => setPicked(o.key)}
              aside={
                <StatusGlyph
                  kind={o.kind}
                  color={
                    o.kind === "free"
                      ? c.free
                      : o.kind === "busy"
                        ? c.busy
                        : o.kind === "down"
                          ? c.danger
                          : c.muted
                  }
                />
              }
              testID={`connector-${o.key}`}
            />
          ))}
        </ChoiceGroup>
      </Card>

      {backNotice && (
        <Notice kind={backNotice.kind} testID="confirm-card-return">
          {backNotice.text}
        </Notice>
      )}
      <Card title={t("confirm.payment")} icon="card">
        <Fact
          label={t("detail.price")}
          // The same price as the charger's page: what applies now, then other rates.
          value={price ? price.lines.join("\n") : t("price.unknown")}
          testID="confirm-price"
        />
        {price?.others.length ? (
          <Fact
            label={t("price.others")}
            value={price.others.join("\n")}
            testID="confirm-price-others"
          />
        ) : null}
        {price?.unexplained || price?.operatorNote ? (
          <View style={styles.gap} testID="confirm-price-note">
            {[price.unexplained, price.operatorNote]
              .filter(Boolean)
              .map((s) => (
                <Text
                  key={s}
                  style={[
                    type.body,
                    { color: c.text, fontSize: fs(fontSize.sm + 1) },
                  ]}
                >
                  {s}
                </Text>
              ))}
          </View>
        ) : null}
        {guest ? (
          <GuestTerms quote={guestQuote} />
        ) : (
          <>
            <Fact
              label={t("confirm.hold")}
              value={
                quote?.holdAmount != null
                  ? i18n.minor(quote.holdAmount, quote.currency)
                  : "…"
              }
              strong
              testID="confirm-hold"
            />
            <Fact
              label={t("confirm.card")}
              value={card ? cardLabel(card) : t("confirm.noCard")}
              testID="confirm-card"
            />
          </>
        )}
        <View style={styles.gap}>
          {!guest && (
            <Text
              style={[
                type.body,
                { color: c.muted, fontSize: fs(fontSize.sm + 1) },
              ]}
            >
              {t("confirm.holdNote")}
            </Text>
          )}
          {quote?.mayRaise && (
            <Text
              style={[
                type.body,
                { color: c.muted, fontSize: fs(fontSize.sm + 1) },
              ]}
            >
              {t("confirm.raiseNote")}
            </Text>
          )}
          {(quote?.demo || (guest && isOfflineDemo())) && (
            <Text
              style={[
                type.strong,
                { color: c.text, fontSize: fs(fontSize.sm + 1) },
              ]}
            >
              {guest ? t("guest.demo") : t("confirm.demo")}
            </Text>
          )}
        </View>
        {guest ? null : addHere ? (
          <>
            {cardNote && (
              <Notice kind={cardNote.kind} testID="confirm-add-card-note">
                {cardNote.text}
              </Notice>
            )}
            <AddCard
              token={token!}
              variant="primary"
              onDone={() =>
                setCardNote({ kind: "info", text: t("wallet.demoAdd") })
              }
              onError={(text) => setCardNote({ kind: "error", text })}
            />
            <Text
              style={[
                type.body,
                { color: c.muted, fontSize: fs(fontSize.sm + 1) },
              ]}
              testID="confirm-add-card-where"
            >
              {t("card.onStripe")}
            </Text>
          </>
        ) : (
          <Button
            label={card ? t("confirm.changeCard") : walletLabel}
            variant="secondary"
            icon="wallet"
            onPress={() => router.push("/wallet")}
            testID="confirm-change-card"
          />
        )}
      </Card>

      {guest && refusal && (
        <Notice kind="error" testID="guest-refusal">
          {refusalText(refusal)}
        </Notice>
      )}
      {guest && openCharge && (
        <Notice
          kind="warning"
          title={t("guest.open.title")}
          testID="guest-open"
        >
          {t("guest.open.body")}
        </Notice>
      )}
      {guest && openCharge && (
        <Button
          label={t("guest.open.show")}
          onPress={() =>
            router.push({ pathname: "/c/[id]", params: { id: openCharge } })
          }
          testID="guest-open-show"
        />
      )}
      {guest &&
        (refusal && FINAL_REFUSALS.includes(refusal) ? (
          <Button
            label={t("guest.signInInstead")}
            onPress={() => router.push("/account")}
            testID="guest-sign-in"
          />
        ) : (
          <GuestAction
            email={email}
            onEmail={(v) => {
              setEmail(v);
              setEmailBad(false);
            }}
            emailBad={emailBad}
            quote={guestQuote}
            busy={busy}
            onContinue={() => void startAsGuest()}
            agreed={agreed}
            onAgreed={(ticked) => {
              setAgreed(ticked);
              if (ticked) setTickAsked(false);
            }}
            asked={tickAsked}
          />
        ))}
      {!guest && quote && quote.holdAmount === null && (
        <Notice kind="error">{t("confirm.noPayments")}</Notice>
      )}
      {!guest && error ? (
        <Notice kind="error" testID="confirm-error">
          {error}
        </Notice>
      ) : null}
      {/* No card yet on the web: "Add a card" above is the one way on. */}
      {!guest && !addHere && (
        <>
          {!card && (
            <Notice kind="info">
              {step === "add" ? t("confirm.needCard") : t("confirm.chooseCard")}
            </Notice>
          )}
          <Button
            label={card ? t("confirm.start") : walletLabel}
            icon={card ? "bolt" : "wallet"}
            busy={busy}
            onPress={() => void start(!!card)}
            testID="confirm-start"
          />
        </>
      )}
    </Page>
  );
}

const styles = StyleSheet.create({
  gap: { gap: space.xs + 2 },
});
