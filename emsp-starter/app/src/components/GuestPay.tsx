import { router } from "expo-router";
import { Linking, Pressable, StyleSheet, Text, View } from "react-native";
import { i18n, t } from "../i18n";
import { config } from "../lib/config";
import type { GuestQuote } from "../lib/guest";
import { currencyName, stopLine } from "../lib/guest-words";
import { fontSize, space, type, useScale, useTheme } from "../theme";
import { Button } from "./Controls";
import { Field } from "./Field";
import { Fact } from "./Page";

/**
 * What a guest reads before "Continue to card" (README, "Wording before the card"): the
 * hold with its currency, the ceiling, the stop, that the card is not saved, and the
 * time the operator's price was listed. The price itself is the confirm screen's own
 * price block above, with all its decimals.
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
        {quote.mode !== "charge_rest" && (
          <Text style={small} testID="guest-ceiling">
            {t("guest.ceiling", { amount: held })}
          </Text>
        )}
        <Text style={small} testID="guest-stop">
          {stopLine(quote)}
        </Text>
        <Text style={small} testID="guest-not-saved">
          {t("guest.cardNotSaved")}
        </Text>
      </View>
    </>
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

/** The email field, the button, the words under it and "Sign in instead". */
export function GuestAction({
  email,
  onEmail,
  emailBad,
  quote,
  busy,
  onContinue,
}: {
  email: string;
  onEmail: (v: string) => void;
  emailBad: boolean;
  quote: GuestQuote | null;
  busy: boolean;
  onContinue: () => void;
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const small = [type.body, { color: c.muted, fontSize: fs(fontSize.sm + 1) }];
  return (
    <View style={styles.gapLg}>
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
        <Text style={small} testID="guest-under-button">
          {t("guest.underButton", {
            minutes: i18n.number(quote?.cardPageMinutes ?? 10),
          })}
        </Text>
        <Text style={small}>{t("guest.accept")}</Text>
        {(config.termsUrl || config.privacyUrl) && (
          <View style={styles.links}>
            {config.termsUrl && (
              <Out label={t("guest.terms")} url={config.termsUrl} />
            )}
            {config.privacyUrl && (
              <Out label={t("guest.privacy")} url={config.privacyUrl} />
            )}
          </View>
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
});
