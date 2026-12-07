import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { i18n, t } from "../i18n";
import { settled, stageOf, type GuestSession } from "../lib/guest";
import { recentGuestCharges } from "../lib/guest-api";
import { phaseText } from "../lib/guest-words";
import { fontSize, space, type, useScale, useTheme } from "../theme";
import { GuestChargeList, type GuestListItem } from "./ChargeLists";
import { Button } from "./Controls";
import { Card, Notice } from "./Page";

/**
 * The Charging tab of a driver who is not signed in, on a network that allows it:
 * the charge still open on this device, the ways to start one, this device's earlier
 * charges, and "Sign in instead". Charges are kept on the device only; signing in
 * later does not move them into an account.
 */
export function GuestCharges() {
  const { c } = useTheme();
  const { fs } = useScale();
  const [sessions, setSessions] = useState<GuestSession[] | null>(null);
  const [error, setError] = useState(false);

  useFocusEffect(
    useCallback(() => {
      let live = true;
      recentGuestCharges().then(
        (list) => {
          if (!live) return;
          setSessions(list);
          setError(false);
        },
        () => live && setError(true),
      );
      return () => {
        live = false;
      };
    }, []),
  );

  const open = sessions?.find((s) => s.charge.state !== "ended" && !settled(s));
  const items: GuestListItem[] = (sessions ?? [])
    .filter((s) => s !== open)
    .map((s) => ({
      id: s.charge.id,
      place: s.place?.name ?? t("history.unknownPlace"),
      detail: [
        i18n.dateTime(s.charge.createdAt),
        phaseText(stageOf(s.charge, s)),
      ]
        .filter(Boolean)
        .join(" · "),
      amount:
        s.payment && (s.payment.totalCharged ?? s.payment.capturedAmount) > 0
          ? i18n.minor(
              s.payment.totalCharged ?? s.payment.capturedAmount,
              s.payment.currency,
            )
          : undefined,
      open: false,
    }));
  const body = [type.body, { color: c.muted, fontSize: fs(fontSize.md) }];

  return (
    <>
      {error && <Notice kind="error">{t("guest.charges.error")}</Notice>}
      {open ? (
        <Card
          title={t("guest.rescan.title")}
          icon="bolt"
          testID="guest-open-card"
        >
          <Text style={body}>{t("guest.rescan.body")}</Text>
          <Text
            style={[type.strong, { color: c.text, fontSize: fs(fontSize.md) }]}
          >
            {[open.place?.name, phaseText(stageOf(open.charge, open))]
              .filter(Boolean)
              .join(" · ")}
          </Text>
          <Button
            label={t("guest.charges.open")}
            icon="bolt"
            onPress={() =>
              router.push({
                pathname: "/c/[id]",
                params: { id: open.charge.id },
              })
            }
            testID="guest-open-charge"
          />
          <Button
            label={t("guest.charges.start")}
            icon="scan"
            variant="secondary"
            onPress={() => router.push("/start")}
            testID="charging-start"
          />
        </Card>
      ) : (
        <Card title={t("charging.empty")} icon="bolt">
          <Text style={body}>{t("charging.body")}</Text>
          <View style={styles.actions}>
            <Button
              label={t("guest.charges.start")}
              icon="scan"
              onPress={() => router.push("/start")}
              style={styles.flex}
              testID="charging-start"
            />
            <Button
              label={t("charging.find")}
              icon="map"
              variant="secondary"
              onPress={() => router.navigate("/")}
              style={styles.flex}
            />
          </View>
        </Card>
      )}
      <Card
        title={t("guest.charges.title")}
        icon="clock"
        testID="guest-history"
      >
        <Text style={body}>{t("guest.charges.body")}</Text>
        {sessions === null ? (
          <Text role="status" style={body}>
            {t("common.loading")}
          </Text>
        ) : items.length ? (
          <GuestChargeList items={items} label={t("guest.charges.title")} />
        ) : (
          <Text style={body}>{t("guest.charges.empty")}</Text>
        )}
      </Card>
      <Card title={t("guest.charges.account")} icon="user">
        <Text style={body}>{t("charging.signIn")}</Text>
        <Button
          label={t("guest.charges.signIn")}
          variant="secondary"
          onPress={() => router.navigate("/account")}
          testID="charging-sign-in"
        />
      </Card>
    </>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm + 4 },
  flex: { flexGrow: 1, flexBasis: 180 },
});
