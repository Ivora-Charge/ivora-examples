import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Share, StyleSheet, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { i18n, t } from "../i18n";
import { typedEmail, type GuestLink } from "../lib/guest";
import { ApiError } from "../lib/api";
import { changeGuestLink, getGuestLink, setGuestEmail } from "../lib/guest-api";
import { qrPath } from "../lib/qr-code";
import { fontSize, space, type, useScale, useTheme } from "../theme";
import { Button } from "./Controls";
import { Field } from "./Field";
import { Card, Notice } from "./Page";

/**
 * The QR code in black on white with its quiet zone, whatever the theme: scanners need
 * the contrast, so these two are not brand colours.
 */
function Qr({ url, size }: { url: string; size: number }) {
  const code = useMemo(() => qrPath(url), [url]);
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`0 0 ${code.size} ${code.size}`}
      role="img"
      aria-label={t("guest.keep.qr")}
      testID="keep-qr"
    >
      <Rect width={code.size} height={code.size} fill="white" />
      <Path d={code.d} fill="black" />
    </Svg>
  );
}

/**
 * "Keep this link" (README, "The session page and finding it again"): offered once the
 * hold is placed, to the guest on its device. The link opens this one charge anywhere:
 * to follow it, stop it and read its receipt, nothing else. It is shown as a QR code
 * (to scan from a desktop to a phone), a copy button and an email, and it can be
 * replaced or turned off, which ends every link given out. The token is in the link's
 * fragment, so no server or referrer sees it.
 */
export function KeepLink({ chargeId }: { chargeId: string }) {
  const { c } = useTheme();
  const { fs, dim } = useScale();
  const [link, setLink] = useState<GuestLink | null>(null);
  const [note, setNote] = useState<{
    kind: "info" | "success" | "error";
    text: string;
  } | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState<"email" | "replace" | "off" | null>(null);

  const load = useCallback(() => {
    getGuestLink(chargeId).then(setLink, () => {});
  }, [chargeId]);
  useEffect(load, [load]);

  const small = [type.body, { color: c.muted, fontSize: fs(fontSize.sm + 1) }];
  const url = link?.link.url ?? null;

  const copy = async () => {
    if (!url) return;
    try {
      if (Platform.OS === "web") {
        await navigator.clipboard.writeText(url);
        setNote({ kind: "success", text: t("guest.keep.copied") });
      } else await Share.share({ message: url });
    } catch {
      setNote({ kind: "error", text: t("guest.keep.copyFailed") });
    }
  };

  const sendEmail = async () => {
    const typed = typedEmail(email);
    if (!typed) return setNote({ kind: "error", text: t("guest.emailBad") });
    setBusy("email");
    setNote(null);
    try {
      const res = await setGuestEmail(chargeId, typed);
      setNote(
        res.demo
          ? { kind: "info", text: t("guest.keep.emailDemo") }
          : res.sent
            ? { kind: "success", text: t("guest.keep.emailSent") }
            : { kind: "info", text: t("guest.keep.emailSaved") },
      );
      load();
    } catch (e) {
      setNote({
        kind: "error",
        text:
          e instanceof ApiError && e.detail === "limit"
            ? t("guest.keep.emailLimit")
            : e instanceof ApiError && e.detail === "not_set_up"
              ? t("guest.keep.emailOff")
              : e instanceof ApiError && e.code === "invalid"
                ? t("guest.emailBad")
                : t("guest.keep.emailFailed"),
      });
    } finally {
      setBusy(null);
    }
  };

  const change = async (action: "replace" | "off") => {
    setBusy(action);
    setNote(null);
    try {
      setLink(await changeGuestLink(chargeId, action));
      setNote({
        kind: "success",
        text: t(
          action === "off" ? "guest.keep.offDone" : "guest.keep.replaced",
        ),
      });
    } catch {
      setNote({ kind: "error", text: t("guest.keep.changeFailed") });
    } finally {
      setBusy(null);
    }
  };

  if (!link || link.link.state === "no_hold") return null;
  const state = link.link.state;
  return (
    <Card title={t("guest.keep.title")} icon="star" testID="keep-link">
      <Text style={small}>{t("guest.keep.body")}</Text>
      {state === "no_address" && (
        <Notice kind="info" testID="keep-no-address">
          {t("guest.keep.noAddress")}
        </Notice>
      )}
      {state === "expired" && (
        <Notice kind="info">{t("guest.keep.expired")}</Notice>
      )}
      {state === "off" && (
        <Notice kind="info" testID="keep-off">
          {t("guest.keep.offDone")}
        </Notice>
      )}
      {url && (
        <>
          <View style={styles.qr}>
            <Qr url={url} size={dim(176)} />
          </View>
          <Text
            style={[
              type.mono,
              { color: c.text, fontSize: fs(fontSize.xs + 1) },
            ]}
            selectable
            testID="keep-url"
          >
            {url}
          </Text>
          {link.link.expiresAt && (
            <Text style={small}>
              {t("guest.keep.until", {
                date: i18n.dateTime(link.link.expiresAt),
              })}
            </Text>
          )}
          <Button
            label={
              Platform.OS === "web"
                ? t("guest.keep.copy")
                : t("guest.keep.share")
            }
            variant="secondary"
            icon="check"
            onPress={() => void copy()}
            testID="keep-copy"
          />
          <Field
            id="keep-email"
            label={t("guest.keep.emailLabel")}
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            testID="keep-email"
          />
          <Button
            label={t("guest.keep.emailSend")}
            icon="mail"
            variant="secondary"
            busy={busy === "email"}
            onPress={() => void sendEmail()}
            testID="keep-email-send"
          />
        </>
      )}
      {note && (
        <Notice kind={note.kind} testID="keep-note">
          {note.text}
        </Notice>
      )}
      {(state === "on" || state === "off") && (
        <View style={styles.row}>
          <Button
            label={t("guest.keep.replace")}
            variant="secondary"
            busy={busy === "replace"}
            onPress={() => void change("replace")}
            style={styles.flex}
            testID="keep-replace"
          />
          {state === "on" && (
            <Button
              label={t("guest.keep.off")}
              variant="secondary"
              busy={busy === "off"}
              onPress={() => void change("off")}
              style={styles.flex}
              testID="keep-off-button"
            />
          )}
        </View>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  qr: { alignItems: "center", paddingVertical: space.sm },
  row: { flexDirection: "row", flexWrap: "wrap", gap: space.sm + 4 },
  flex: { flexGrow: 1, flexBasis: 160 },
});
