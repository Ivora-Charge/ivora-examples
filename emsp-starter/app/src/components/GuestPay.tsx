import { router } from "expo-router";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { i18n, t } from "../i18n";
import { config } from "../lib/config";
import { needsTick, type GuestQuote } from "../lib/guest";
import { currencyName, termRows } from "../lib/guest-words";
import { fontSize, radius, space, type, useScale, useTheme } from "../theme";
import { Button } from "./Controls";
import { Field } from "./Field";
import { Icon } from "./Icon";
import { Fact } from "./Page";

/**
 * What a guest reads before "Continue to card" (README, "Wording before the card"): the
 * hold with its currency, the ceiling, the stop, that the card is not saved, and the
 * time the operator's price was listed. In Charge the rest the ceiling's place is taken
 * by the bill and the later charge, and the card line says how long the card is saved
 * (Amendment 1, section 4). The price itself is the confirm screen's own price block
 * above, with all its decimals.
 */
export function GuestTerms({ quote }: { quote: GuestQuote | null }) {
  const { c } = useTheme();
  const { fs } = useScale();
  const small = [type.body, { color: c.muted, fontSize: fs(fontSize.sm + 1) }];
  if (!quote)
    return (
      <Text role="status" style={small}>
        {t("guest.quoteLoading")}
      </Text>
    );
  const at = Date.parse(quote.pricedAt);
  const zone = i18n.deviceZone();
  const when = i18n.zoned(Number.isFinite(at) ? at : Date.now(), zone);
  const held = i18n.minor(quote.holdAmount, quote.currency);
  return (
    <>
      <Fact
        label={t("confirm.hold")}
        value={held}
        strong
        testID="confirm-hold"
      />
      <View style={styles.gap} testID="guest-terms">
        <Text style={small} testID="guest-price-time">
          {t("guest.priceTime", { time: when.time, date: when.date })}
        </Text>
        <Text
          style={[
            type.strong,
            { color: c.text, fontSize: fs(fontSize.sm + 1) },
          ]}
          testID="guest-hold"
        >
          {t("guest.hold", {
            amount: held,
            currency: currencyName(quote.currency),
            code: quote.currency,
          })}
        </Text>
        {termRows(quote).map((row) => (
          <Text style={small} key={row.id} testID={ROW_ID[row.id]}>
            {row.text}
          </Text>
        ))}
      </View>
    </>
  );
}

/** The rows' test IDs; the card row keeps the name it had before Charge the rest. */
const ROW_ID = {
  ceiling: "guest-ceiling",
  bill: "guest-bill",
  later: "guest-later",
  stop: "guest-stop",
  card: "guest-not-saved",
} as const;

/** A link the app may open: https only, as for the app's own settings. */
const https = (url: string | null | undefined) =>
  url && /^https:\/\//i.test(url) ? url : undefined;

/**
 * The agreement of Charge the rest: a box, not ticked until the guest ticks it, with
 * the server's sentence as its label. The whole row is the control, so the tap target
 * is the text as well as the box. With a keyboard, Space or Enter ticks it.
 */
function Agreement({
  text,
  ticked,
  onChange,
}: {
  text: string;
  ticked: boolean;
  onChange: (ticked: boolean) => void;
}) {
  const { c } = useTheme();
  const { fs, dim } = useScale();
  return (
    <Pressable
      role="checkbox"
      aria-checked={ticked}
      aria-label={text}
      onPress={() => onChange(!ticked)}
      // Web: a checkbox is ticked with Space; a Pressable alone answers only Enter
      // unless it is a button. React Native's types lack `onKeyDown`.
      {...({
        onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
          if (e.key !== " " && e.key !== "Spacebar") return;
          e.preventDefault?.();
          onChange(!ticked);
        },
      } as object)}
      style={styles.agree}
      testID="guest-agree"
    >
      <View
        style={[
          styles.box,
          { width: dim(24), height: dim(24) },
          ticked
            ? { backgroundColor: c.primary, borderColor: c.primary }
            : { backgroundColor: c.surface, borderColor: c.text },
        ]}
      >
        {ticked && <Icon name="check" color={c.onPrimary} size={18} />}
      </View>
      <Text
        style={[
          type.body,
          styles.flex,
          { color: c.text, fontSize: fs(fontSize.sm + 1) },
        ]}
      >
        {text}
      </Text>
    </Pressable>
  );
}

/** A link to the network's own page, opened outside the app. */
function Out({ label, url }: { label: string; url: string }) {
  const { c } = useTheme();
  const { fs } = useScale();
  return (
    <Pressable
      role="link"
      aria-label={label}
      onPress={() => void Linking.openURL(url)}
      style={styles.link}
    >
      <Text
        style={[
          type.strong,
          styles.underline,
          { color: c.text, fontSize: fs(fontSize.sm + 1) },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * The agreement box (Charge the rest only), the email field, the button, the words
 * under it and "Sign in instead". In Charge the rest "Continue to card" does nothing
 * until the box is ticked, and "Tick the box to continue." stays under it until then;
 * `asked` (a press without the tick, or the server asking for it) makes that line
 * stand out and announces it.
 */
export function GuestAction({
  email,
  onEmail,
  emailBad,
  quote,
  busy,
  onContinue,
  agreed = false,
  onAgreed = () => {},
  asked = false,
}: {
  email: string;
  onEmail: (v: string) => void;
  emailBad: boolean;
  quote: GuestQuote | null;
  busy: boolean;
  onContinue: () => void;
  agreed?: boolean;
  onAgreed?: (ticked: boolean) => void;
  asked?: boolean;
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const small = [type.body, { color: c.muted, fontSize: fs(fontSize.sm + 1) }];
  const agreement = quote?.mode === "charge_rest" ? quote.agreement : null;
  const untick = needsTick(quote, agreed);
  // The terms the agreement names, when the server says where they are.
  const termsUrl = https(agreement?.termsUrl) ?? config.termsUrl;
  return (
    <View style={styles.gapLg}>
      {agreement && (
        <Agreement text={agreement.text} ticked={agreed} onChange={onAgreed} />
      )}
      <Field
        id="guest-email"
        label={t("guest.emailLabel")}
        hint={emailBad ? t("guest.emailBad") : t("guest.emailHint")}
        value={email}
        onChangeText={onEmail}
        keyboardType="email-address"
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="email"
        testID="guest-email"
      />
      <Button
        label={t("guest.continue")}
        icon="card"
        busy={busy}
        onPress={quote ? onContinue : () => {}}
        testID="guest-continue"
      />
      <View style={styles.gap}>
        {untick && (
          <Text
            role={asked ? "alert" : undefined}
            style={
              asked
                ? [
                    type.strong,
                    { color: c.text, fontSize: fs(fontSize.sm + 1) },
                  ]
                : small
            }
            testID="guest-agree-hint"
          >
            {t("guest.agree.hint")}
          </Text>
        )}
        <Text style={small} testID="guest-under-button">
          {t("guest.underButton", {
            minutes: i18n.number(quote?.cardPageMinutes ?? 10),
          })}
        </Text>
        {/* Nothing to accept where there is nothing to read. */}
        {(termsUrl || config.privacyUrl) && (
          <>
            <Text style={small} testID="guest-accept">
              {t("guest.accept")}
            </Text>
            <View style={styles.links}>
              {termsUrl && <Out label={t("guest.terms")} url={termsUrl} />}
              {config.privacyUrl && (
                <Out label={t("guest.privacy")} url={config.privacyUrl} />
              )}
            </View>
          </>
        )}
      </View>
      <Button
        label={t("guest.signInInstead")}
        variant="secondary"
        onPress={() => router.push("/account")}
        testID="guest-sign-in"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  gap: { gap: space.xs + 2 },
  gapLg: { gap: space.md },
  links: { flexDirection: "row", flexWrap: "wrap", gap: space.md },
  link: { minHeight: 44, justifyContent: "center" },
  underline: { textDecorationLine: "underline" },
  flex: { flex: 1 },
  agree: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: space.sm + 4,
    minHeight: 44,
  },
  box: {
    borderWidth: 2,
    borderRadius: radius.sm,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 1,
  },
});
