import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { canAddCard } from "../../components/AddCard";
import { useAuth } from "../../components/AuthProvider";
import { Choice, ChoiceGroup } from "../../components/Choice";
import { EvseIdText } from "../../components/ChargerList";
import { Button } from "../../components/Controls";
import { StatusGlyph } from "../../components/Icon";
import { Card, Fact, Notice, Page } from "../../components/Page";
import { CardBeforeSignIn, PhoneAppLinks } from "../../components/PhoneApp";
import { i18n, t } from "../../i18n";
import {
  ApiError,
  getCards,
  getLocation,
  getQuote,
  startCharge,
} from "../../lib/api";
import { cardStep } from "../../lib/card-step";
import { cardLabel, problemText } from "../../lib/charge-words";
import {
  oneRequest,
  startProblem,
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
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [picked, setPicked] = useState<string | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // "Check for my card", after saving one in the phone app.
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState<"" | "stillNone" | "failed">("");
  // One request ID per start: a double tap or a retry returns the same start.
  const request = useState(oneRequest)[0];

  useEffect(() => {
    if (!token) return;
    let live = true;
    Promise.all([getLocation(id), getCards(token)]).then(
      ([location, cards]) =>
        live && setLoad({ state: "ready", location, cards }),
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
  }, [id, token]);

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

  const checkCards = async () => {
    if (!token) return;
    setChecking(true);
    setChecked("");
    try {
      const cards = await getCards(token);
      setLoad((l) => (l.state === "ready" ? { ...l, cards } : l));
      if (!cards.length) setChecked("stillNone");
    } catch {
      setChecked("failed");
    } finally {
      setChecking(false);
    }
  };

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

  if (auth.state === "signedOut")
    return (
      <Page title={t("confirm.title")}>
        <Notice kind="info">{t("confirm.signIn")}</Notice>
        <CardBeforeSignIn />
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
  const step = cardStep(load.cards, canAddCard);
  const walletLabel = canAddCard ? t("wallet.addOrChoose") : t("wallet.choose");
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
    <Page title={t("confirm.title")} testID="confirm-screen">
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
        <View style={styles.gap}>
          <Text
            style={[
              type.body,
              { color: c.muted, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {t("confirm.holdNote")}
          </Text>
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
          {quote?.demo && (
            <Text
              style={[
                type.strong,
                { color: c.text, fontSize: fs(fontSize.sm + 1) },
              ]}
            >
              {t("confirm.demo")}
            </Text>
          )}
        </View>
        {step !== "phoneApp" && (
          <Button
            label={card ? t("confirm.changeCard") : walletLabel}
            variant="secondary"
            icon="wallet"
            onPress={() => router.push("/wallet")}
            testID="confirm-change-card"
          />
        )}
      </Card>

      {quote && quote.holdAmount === null && (
        <Notice kind="error">{t("confirm.noPayments")}</Notice>
      )}
      {error ? (
        <Notice kind="error" testID="confirm-error">
          {error}
        </Notice>
      ) : null}
      {step === "phoneApp" ? (
        // No Wallet button here: on the web it could not add a card either.
        <>
          <Notice
            kind="info"
            title={t("phoneApp.noCardTitle")}
            testID="confirm-phone-app"
          >
            <Text
              style={[
                type.body,
                { color: c.text, fontSize: fs(fontSize.sm + 1) },
              ]}
            >
              {t("phoneApp.noCardBody", {
                email: auth.state === "signedIn" ? auth.driver.email : "",
              })}
            </Text>
            <PhoneAppLinks />
            {/* Always on the page, even empty: screen readers announce what
                changes in a live region, not a region that arrives with its words.
                A View, because React Native maps aria-live on View (to
                accessibilityLiveRegion), not on Text. */}
            <View
              aria-live="polite"
              style={checked ? undefined : styles.empty}
              testID="confirm-card-check-live"
            >
              {checked ? (
                <Text
                  style={[
                    type.strong,
                    { color: c.text, fontSize: fs(fontSize.sm + 1) },
                  ]}
                  testID="confirm-card-check"
                >
                  {checked === "stillNone"
                    ? t("phoneApp.stillNone")
                    : t("phoneApp.checkFailed")}
                </Text>
              ) : null}
            </View>
          </Notice>
          <Button
            label={t("phoneApp.check")}
            icon="card"
            busy={checking}
            onPress={() => void checkCards()}
            testID="confirm-check-card"
          />
        </>
      ) : (
        <>
          {!card && (
            <Notice kind="info">
              {canAddCard ? t("confirm.needCard") : t("confirm.chooseCard")}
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
  // Out of the flow, so the empty region adds no gap under the notice's words.
  empty: { position: "absolute" },
});
