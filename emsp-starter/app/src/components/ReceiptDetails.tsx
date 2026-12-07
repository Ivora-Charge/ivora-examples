import { Text } from "react-native";
import { i18n, t } from "../i18n";
import { stopText } from "../lib/charge-words";
import type { Receipt } from "../lib/charging";
import type { ReceiptMoney } from "../lib/guest";
import { present } from "../lib/present";
import { fontSize, type, useScale, useTheme } from "../theme";
import { EvseIdText } from "./ChargerList";
import { Card, Fact, Notice } from "./Page";

const p = present(i18n);

/**
 * The parts of a receipt both screens show, the driver's and the guest's: where and
 * when, the energy, what the session cost, what was held, charged and refunded, and why
 * the session stopped when we stopped it. All figures are the payment's own.
 *
 * `guest` is a guest's receipt only (`receiptMoney` and `receiptNotes`): with a second
 * charge that went through (Charge the rest) the payment shows both charges and their
 * total, and says the statement has two; while it is on its way it says so. A
 * shortfall's words are then the guest screen's own notice, not this card's.
 */
export function ReceiptDetails({
  receipt: r,
  guest,
}: {
  receipt: Receipt;
  guest?: ReceiptMoney & { two: string | null; pending: string | null };
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const money = (minor: number) => i18n.minor(minor, r.currency);
  const why = stopText(r.stopCode, { minor: r.held, currency: r.currency });
  const two = guest?.rest?.status === "succeeded" ? guest.rest : null;
  const refunded = guest?.refunded ?? r.refunded;
  const line = [type.body, { color: c.text, fontSize: fs(fontSize.sm + 1) }];
  const where = [r.place.name, r.place.address, r.place.city]
    .filter(Boolean)
    .join(", ");
  return (
    <>
      {r.demo && <Notice kind="info">{t("receipt.demo")}</Notice>}
      <Card title={r.place.name ?? t("receipt.session")} icon="receipt">
        <Fact label={t("receipt.where")} value={where} />
        <Fact
          label={t("receipt.charger")}
          // The end that tells this charger from its neighbours in bold, as the
          // list and the confirm screen show it, to check against the charger.
          value={
            <EvseIdText
              id={r.place.evseId}
              size={fs(fontSize.md)}
              color={c.text}
            />
          }
          testID="receipt-charger"
        />
        {r.place.connector ? (
          <Fact
            label={t("receipt.connector")}
            value={p.connector(r.place.connector)}
          />
        ) : null}
        <Fact label={t("receipt.started")} value={i18n.dateTime(r.startedAt)} />
        <Fact label={t("receipt.ended")} value={i18n.dateTime(r.endedAt)} />
        <Fact
          label={t("receipt.duration")}
          value={i18n.duration(r.hours * 3600)}
        />
        <Fact
          label={t("receipt.energy")}
          value={i18n.kwh(r.kwh)}
          testID="receipt-energy"
        />
      </Card>
      <Card title={t("receipt.payment")} icon="card">
        <Fact
          label={t("receipt.sessionCost")}
          value={t(
            r.sessionCost.vatIncluded ? "receipt.inclVat" : "receipt.exclVat",
            {
              amount: money(r.sessionCost.amount),
            },
          )}
        />
        <Fact label={t("receipt.held")} value={money(r.held)} />
        {guest && two ? (
          <>
            <Fact
              label={t("guest.receipt.fromHold")}
              value={money(guest.fromHold)}
              testID="receipt-from-hold"
            />
            <Fact
              label={t("guest.receipt.aboveHold")}
              value={money(two.charged)}
              testID="receipt-above-hold"
            />
            <Fact
              label={t("guest.receipt.total")}
              value={money(guest.total)}
              strong
              testID="receipt-charged"
            />
          </>
        ) : (
          <Fact
            label={t("receipt.charged")}
            value={money(guest?.total ?? r.charged)}
            strong
            testID="receipt-charged"
          />
        )}
        {refunded > 0 && (
          <Fact label={t("receipt.refunded")} value={money(refunded)} />
        )}
        {guest?.two ? (
          <Text style={line} testID="receipt-two-charges">
            {guest.two}
          </Text>
        ) : null}
        {guest?.pending ? (
          <Text role="status" style={line} testID="receipt-rest-pending">
            {guest.pending}
          </Text>
        ) : null}
        {r.paymentStatus === "released" && (
          <Text
            style={[
              type.body,
              { color: c.text, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {t("receipt.released")}
          </Text>
        )}
        {r.shortfall && !guest ? (
          <Text
            style={[
              type.body,
              { color: c.text, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {t("receipt.shortfall", { amount: money(r.charged) })}
          </Text>
        ) : null}
        {r.underReview && !why && (
          <Text
            style={[
              type.body,
              { color: c.muted, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {t("receipt.review")}
          </Text>
        )}
      </Card>
      {why && (
        <Notice
          kind="warning"
          title={t("charge.stoppedTitle")}
          testID="receipt-stop-reason"
        >
          {why}
        </Notice>
      )}
    </>
  );
}
