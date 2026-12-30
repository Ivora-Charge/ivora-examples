import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { useAuth } from "../../components/AuthProvider";
import { Button } from "../../components/Controls";
import { Notice, Page } from "../../components/Page";
import { ReceiptDetails } from "../../components/ReceiptDetails";
import { t } from "../../i18n";
import { ApiError, emailReceipt, getReceipt } from "../../lib/api";
import type { Receipt } from "../../lib/charging";
import { fontSize, space, type, useScale, useTheme } from "../../theme";

type Load =
  | { state: "loading" }
  | { state: "notReady" }
  | { state: "error" }
  | { state: "ready"; receipt: Receipt };

/**
 * A charge's receipt, from the CPO's CDR and the payment's own figures: where and when,
 * the energy, what the session cost, what was held, charged and refunded, and why the
 * session stopped when we stopped it. The driver can have it emailed again.
 */
export default function ReceiptPage() {
  const { c } = useTheme();
  const { fs } = useScale();
  const auth = useAuth();
  const token = auth.token;
  const { id } = useLocalSearchParams<{ id: string }>();
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [mail, setMail] = useState<{
    kind: "success" | "info" | "error";
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    let live = true;
    getReceipt(token, id).then(
      (receipt) => live && setLoad({ state: "ready", receipt }),
      (e: unknown) =>
        live &&
        setLoad(
          e instanceof ApiError && e.code === "http_409"
            ? { state: "notReady" }
            : { state: "error" },
        ),
    );
    return () => {
      live = false;
    };
  }, [token, id]);

  const send = async () => {
    if (!token) return;
    setBusy(true);
    setMail(null);
    try {
      const res = await emailReceipt(token, id);
      setMail(
        res.demo
          ? { kind: "info", text: t("receipt.emailDemo") }
          : { kind: "success", text: t("receipt.emailed") },
      );
    } catch (e) {
      setMail({
        kind: "error",
        text:
          e instanceof ApiError && e.code === "rate_limited"
            ? t("receipt.emailLimited")
            : e instanceof ApiError && e.code === "http_503"
              ? t("receipt.emailOff")
              : t("receipt.emailFailed"),
      });
    } finally {
      setBusy(false);
    }
  };

  if (load.state !== "ready")
    return (
      <Page title={t("receipt.title")}>
        {load.state === "loading" ? (
          <Text
            role="status"
            style={[type.body, { color: c.muted, fontSize: fs(fontSize.md) }]}
          >
            {t("common.loading")}
          </Text>
        ) : (
          <Notice
            kind={load.state === "notReady" ? "info" : "error"}
            testID="receipt-not-ready"
          >
            {load.state === "notReady"
              ? t("receipt.notReady")
              : t("receipt.error")}
          </Notice>
        )}
      </Page>
    );

  const r = load.receipt;

  return (
    <Page title={t("receipt.title")} testID="receipt">
      <ReceiptDetails receipt={r} />
      {mail && (
        <Notice kind={mail.kind} testID="receipt-email-result">
          {mail.text}
        </Notice>
      )}
      <View style={styles.actions}>
        <Button
          label={t("receipt.email")}
          icon="mail"
          busy={busy}
          onPress={() => void send()}
          testID="receipt-email"
        />
        {r.locationId && (
          <Button
            label={t("report.open")}
            icon="flag"
            variant="secondary"
            onPress={() =>
              router.push({
                pathname: "/report",
                params: { location: r.locationId! },
              })
            }
            testID="receipt-report"
          />
        )}
      </View>
      <Text
        style={[type.mono, { color: c.muted, fontSize: fs(fontSize.xs) }]}
        selectable
      >
        {t("receipt.reference", { id: r.paymentId })}
      </Text>
    </Page>
  );
}

const styles = StyleSheet.create({
  actions: { gap: space.sm + 4 },
});
