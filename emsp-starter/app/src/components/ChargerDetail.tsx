import { router } from "expo-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { i18n, t } from "../i18n";
import { ApiError, getFavourites, getLocation, setFavourite } from "../lib/api";
import { directionsUrl } from "../lib/directions";
import type { OpenState } from "../lib/hours";
import { present } from "../lib/present";
import { evseKind, type StatusKind } from "../lib/status";
import type { LocationDetail, LocationSummary } from "../lib/types";
import {
  fontSize,
  radius,
  space,
  type,
  useScale,
  useTheme,
  useWide,
  type Palette,
} from "../theme";
import { useAuth } from "./AuthProvider";
import { useGuestCharging } from "./StatusProvider";
import { Button, Section } from "./Controls";
import { ChargerList, rowsOf, type Row } from "./ChargerList";
import { Icon, StatusGlyph } from "./Icon";

const p = present(i18n);

/** The controls that move between the pinned and the inline layout. */
const MOVING = [
  "directions",
  "charge",
  "detail-report",
  "favourite-toggle",
  "detail-close",
];

const byTestId = (id: string) =>
  document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** The least height the card keeps for its details above pinned buttons. */
const CARD_MIN_DETAILS = 120;

const statusColor = (kind: StatusKind, c: Palette) =>
  kind === "free"
    ? c.free
    : kind === "busy"
      ? c.busy
      : kind === "down"
        ? c.danger
        : c.muted;

type Load =
  | { state: "loading" }
  | { state: "error"; notFound: boolean }
  | { state: "ready"; locations: LocationDetail[] };

/**
 * A charger's page: where it is, its price from the tariff, its connectors with EVSE
 * IDs and status, opening hours, directions, and the way to charge. A floating card
 * beside the map on wide screens, a full page on phones. Directions and the charge
 * action are pinned under the scrolling details, in the card and on a phone's page,
 * while there is room for both; "Report a problem" ends the details.
 */
export function ChargerDetail({
  ids,
  summary,
  variant,
  onClose,
}: {
  /**
   * The location IDs of the place's members (one for a plain location). Never the
   * place's own ID: it changes when a member joins or leaves a search.
   */
  ids: string[];
  /** What the list already knows, shown while the rest loads. */
  summary?: LocationSummary;
  variant: "card" | "page";
  onClose: () => void;
}) {
  const { c } = useTheme();
  const { fs, dim } = useScale();
  const wide = useWide();
  const insets = useSafeAreaInsets();
  const auth = useAuth();
  // Signed out, a driver can still charge where the network allows it without an
  // account: "Charge here" opens the guest confirm screen.
  const guestOn = useGuestCharging();
  const canCharge =
    auth.state === "signedIn" || (auth.state === "signedOut" && guestOn);
  const [load, setLoad] = useState<Load>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  // Starred when any member is, as the server counts a place; starring sets all.
  const [favourite, setFav] = useState<boolean | null>(null);
  const key = ids.join(",");
  // Measured, to know whether pinned buttons leave the details enough room.
  const [frameHeight, setFrameHeight] = useState(0);
  const [headerHeight, setHeaderHeight] = useState(0);
  const [buttonsHeight, setButtonsHeight] = useState(0);
  const token = auth.token;

  useEffect(() => {
    let live = true;
    setLoad({ state: "loading" });
    Promise.all(ids.map((id) => getLocation(id))).then(
      (locations) => live && setLoad({ state: "ready", locations }),
      (e: unknown) =>
        live &&
        setLoad({
          state: "error",
          notFound: e instanceof ApiError && e.code === "not_found",
        }),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);

  // Whether this place is one of the driver's favourites (signed in only).
  useEffect(() => {
    setFav(null);
    if (!token) return;
    let live = true;
    getFavourites(token).then(
      (list) => live && setFav(list.some((f) => ids.includes(f.locationId))),
      () => {},
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, token]);

  const toggleFavourite = async () => {
    if (!token || favourite === null) return;
    const next = !favourite;
    setFav(next);
    try {
      // One favourite per location, as stored: a place's members all together.
      await Promise.all(ids.map((id) => setFavourite(token, id, next)));
    } catch {
      setFav(!next);
    }
  };

  const first = load.state === "ready" ? load.locations[0] : undefined;
  // The members may carry different names; the place then goes by the list's name
  // (the commonest), or its address.
  const place =
    load.state === "ready" && first
      ? {
          ...first,
          name: load.locations.every((l) => l.name === first.name)
            ? first.name
            : (summary?.name ?? first.address),
        }
      : summary;
  const distance =
    summary?.distance_m !== undefined
      ? i18n.distance(summary.distance_m)
      : undefined;
  const lang = i18n.locale.split("-")[0];
  // The card sits under the map screen's own heading; the page is a screen.
  const sectionLevel = variant === "card" ? 3 : 2;
  const text = (list?: { language: string; text: string }[]) =>
    (list?.find((d) => d.language === lang) ?? list?.[0])?.text;

  // A charger's own "Charge here": that member's location and that EVSE, never the
  // place. `base` is how many chargers come before this location's in the place, so
  // the confirm screen can number them as the list did.
  const evseIdsOf = (all: Row[]) =>
    all.flatMap((r) => (r.evse.evse_id ? [r.evse.evse_id] : []));
  const charge = (r: Row, all: Row[]) =>
    canCharge
      ? router.push({
          pathname: "/charge/[id]",
          params: {
            id: r.locationId,
            evse: r.evse.uid,
            ...(r.base !== undefined ? { base: String(r.base) } : {}),
            // The place's EVSE IDs: only for the bold end (not stored, not sent).
            ...(evseIdsOf(all).length > 1
              ? { ids: evseIdsOf(all).join(",") }
              : {}),
          },
        })
      : router.push("/account");
  // One location: the confirm screen picks the connector, as before. A place of
  // several: the driver picks the charger in the list, or scans or types its ID.
  const single = ids.length === 1;

  // `sticky`: the card's header stays at the top of the scrolling card while the
  // buttons are pinned. It is one element in both layouts (only its style changes),
  // so a reading position or a selection in it survives the switch.
  const renderHeader = (sticky: boolean) => {
    // The header's own controls are always in view: without this the scroller's
    // top padding (below) would scroll the details when one of them takes focus.
    const inHeader =
      sticky && Platform.OS === "web" ? inPadding(headerHeight) : null;
    return (
      <View
        style={[
          styles.header,
          { backgroundColor: c.primary },
          sticky && Platform.OS === "web" ? stickyTop : null,
        ]}
        // Web: focus rings in here use `focusOnPrimary` (see WebStyles.web.tsx).
        {...({ dataSet: { onPrimary: "true" } } as object)}
        onLayout={(e) => setHeaderHeight(e.nativeEvent.layout.height)}
      >
        <View style={styles.headerTop}>
          <Text
            style={[
              type.strong,
              styles.flex,
              { color: c.onPrimary, fontSize: fs(fontSize.sm) },
            ]}
          >
            {[place?.operator, distance].filter(Boolean).join(" · ")}
          </Text>
          {favourite !== null && (
            <View
              style={[styles.close, { backgroundColor: `${c.onPrimary}26` }]}
            >
              <Pressable
                role="switch"
                aria-checked={favourite}
                aria-label={t("favourites.toggle")}
                onPress={() => void toggleFavourite()}
                style={[styles.closeHit, inHeader]}
                testID="favourite-toggle"
              >
                <Icon name="star" color={c.onPrimary} filled={favourite} />
              </Pressable>
            </View>
          )}
          <View style={[styles.close, { backgroundColor: `${c.onPrimary}26` }]}>
            <HeaderButton
              icon={variant === "card" ? "close" : "back"}
              label={variant === "card" ? t("detail.close") : t("detail.back")}
              onPress={onClose}
              color={c.onPrimary}
              style={inHeader}
            />
          </View>
        </View>
        <Text
          role="heading"
          // The card sits under the map screen's own heading; the page is a screen.
          aria-level={variant === "card" ? 2 : 1}
          style={[
            type.heading,
            styles.name,
            { color: c.onPrimary, fontSize: fs(fontSize.xl + 4) },
          ]}
          testID="detail-name"
        >
          {place?.name ?? t("detail.title")}
        </Text>
        {place && (
          <Text
            style={[
              type.body,
              { color: c.onPrimary, fontSize: fs(fontSize.sm + 1) },
            ]}
          >
            {[p.address(place), p.parking(place.parking_type)]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        )}
      </View>
    );
  };

  let body;
  if (load.state === "loading")
    body = (
      <Text
        role="status"
        style={[type.body, { color: c.muted, fontSize: fs(fontSize.md) }]}
      >
        {t("detail.loading")}
      </Text>
    );
  else if (load.state === "error")
    body = (
      <View style={styles.gap} role="alert">
        <Text
          style={[type.strong, { color: c.text, fontSize: fs(fontSize.md) }]}
        >
          {load.notFound ? t("detail.notFound") : t("detail.error")}
        </Text>
        {!load.notFound && (
          <Button
            label={t("results.retry")}
            variant="secondary"
            onPress={() => setAttempt((n) => n + 1)}
          />
        )}
      </View>
    );
  else {
    const locs = load.locations;
    const l = locs[0];
    const rows = rowsOf(locs);
    // One tariff for every charger: the price section says it. Several, or members
    // in different currencies: each charger's own price is in its row, never a
    // combined "from".
    const tariffs = new Set(rows.map((r) => r.tariffKey));
    const priced = l.evses
      .flatMap((e) => e.connectors)
      .find((x) => x.price)?.price;
    const sharedPrice = tariffs.size <= 1;
    const price = priced && sharedPrice ? p.detailPrice(priced) : undefined;
    // Members that keep different hours are listed one by one.
    const sameHours = (a: LocationDetail, b: LocationDetail) =>
      JSON.stringify(a.opening_times) === JSON.stringify(b.opening_times);
    const hourSets = locs.filter(
      (m, i) => locs.findIndex((o) => sameHours(o, m)) === i,
    );
    const directions = text(l.directions);
    body = (
      <View>
        <Section level={sectionLevel} title={t("detail.price")} first>
          {price ? (
            <View style={styles.gapSm} testID="detail-price">
              <Text
                style={[
                  type.heading,
                  { color: c.text, fontSize: fs(fontSize.xl) },
                ]}
                testID="detail-price-now"
              >
                {price.amount}
              </Text>
              {price.tiers.map((line) => (
                // A rate that applies instead at some power: as plain as the line above.
                <Text
                  key={line}
                  style={[
                    type.heading,
                    { color: c.text, fontSize: fs(fontSize.lg) },
                  ]}
                  testID="detail-price-tier"
                >
                  {line}
                </Text>
              ))}
              {price.session ? (
                <Text
                  style={[
                    type.strong,
                    { color: c.text, fontSize: fs(fontSize.md) },
                  ]}
                >
                  {price.session}
                </Text>
              ) : null}
              {price.later.map((line) => (
                // A fee added later in the session: part of the price, not an alternative.
                <Text
                  key={line}
                  style={[
                    type.strong,
                    { color: c.text, fontSize: fs(fontSize.md) },
                  ]}
                  testID="detail-price-later"
                >
                  {line}
                </Text>
              ))}
              {[price.min, price.max, price.vat].filter(Boolean).map((s) => (
                <Text
                  key={s}
                  style={[
                    type.body,
                    { color: c.muted, fontSize: fs(fontSize.sm) },
                  ]}
                >
                  {s}
                </Text>
              ))}
              {price.others.length > 0 && (
                <View style={styles.otherPrices} testID="detail-price-others">
                  <Text
                    role="heading"
                    aria-level={sectionLevel + 1}
                    style={[
                      type.strong,
                      { color: c.text, fontSize: fs(fontSize.sm + 1) },
                    ]}
                  >
                    {t("price.others")}
                  </Text>
                  {price.others.map((line) => (
                    <Text
                      key={line}
                      style={[
                        type.body,
                        { color: c.text, fontSize: fs(fontSize.sm + 1) },
                      ]}
                    >
                      {line}
                    </Text>
                  ))}
                </View>
              )}
              {price.unexplained ? (
                <Text
                  style={[
                    type.body,
                    { color: c.text, fontSize: fs(fontSize.sm + 1) },
                  ]}
                  testID="detail-price-unexplained"
                >
                  {price.unexplained}
                </Text>
              ) : null}
              {price.operatorNote ? (
                <Text
                  style={[
                    type.body,
                    { color: c.muted, fontSize: fs(fontSize.sm) },
                  ]}
                  testID="detail-price-note"
                >
                  {price.operatorNote}
                </Text>
              ) : null}
              <Text
                style={[
                  type.body,
                  { color: c.muted, fontSize: fs(fontSize.sm) },
                ]}
              >
                {t("price.displayOnly")}
              </Text>
            </View>
          ) : (
            <Text
              style={[type.body, { color: c.muted, fontSize: fs(fontSize.md) }]}
              testID="detail-price-per-charger"
            >
              {sharedPrice ? t("price.unknown") : t("price.perCharger")}
            </Text>
          )}
        </Section>

        <Section level={sectionLevel} title={t("detail.chargers")}>
          <ChargerList
            locations={locs}
            level={sectionLevel}
            signedIn={canCharge}
            onScan={() => router.push(canCharge ? "/start" : "/account")}
            onCharge={(r) => charge(r, rows)}
          />
        </Section>

        {hourSets.map((m) => {
          const h = p.hours(m);
          return (
            <Section
              key={m.id}
              level={sectionLevel}
              title={t("detail.hours")}
              aside={h.current ? <OpenNow current={h.current} /> : undefined}
            >
              {hourSets.length > 1 && (
                <Text
                  style={[
                    type.strong,
                    { color: c.text, fontSize: fs(fontSize.sm + 1) },
                  ]}
                  testID="detail-hours-members"
                >
                  {locs
                    .filter((o) => sameHours(o, m))
                    .map((o) => o.name)
                    .join(", ")}
                </Text>
              )}
              {h.lines.map((line) => (
                <Text
                  key={line}
                  style={[
                    type.body,
                    { color: c.text, fontSize: fs(fontSize.md) },
                  ]}
                >
                  {line}
                </Text>
              ))}
              {h.exceptions.length > 0 && (
                <View style={styles.exceptions} testID="detail-exceptions">
                  <Text
                    role="heading"
                    aria-level={sectionLevel + 1}
                    style={[
                      type.strong,
                      { color: c.text, fontSize: fs(fontSize.sm + 1) },
                    ]}
                  >
                    {t("detail.exceptional")}
                  </Text>
                  {h.exceptions.map((line) => (
                    <Text
                      key={line}
                      style={[
                        type.body,
                        { color: c.text, fontSize: fs(fontSize.md) },
                      ]}
                    >
                      {line}
                    </Text>
                  ))}
                </View>
              )}
              {h.zoneNote ? (
                <Text
                  testID="detail-zone"
                  style={[
                    type.body,
                    styles.zoneNote,
                    { color: c.muted, fontSize: fs(fontSize.sm) },
                  ]}
                >
                  {h.zoneNote}
                </Text>
              ) : null}
            </Section>
          );
        })}

        {directions ? (
          <Section level={sectionLevel} title={t("detail.gettingThere")}>
            <Text
              style={[type.body, { color: c.text, fontSize: fs(fontSize.md) }]}
            >
              {directions}
            </Text>
          </Section>
        ) : null}
      </View>
    );
  }

  // Side by side while each has room for its label in two lines at most; stacked when
  // the card or the screen is narrower than that, or the driver's text is larger.
  const buttons = place && (
    <View
      style={styles.actions}
      onLayout={(e) => setButtonsHeight(e.nativeEvent.layout.height)}
    >
      <Button
        label={t("detail.directions")}
        icon="directions"
        variant="secondary"
        onPress={() =>
          void Linking.openURL(
            directionsUrl(place.coordinates, place.name, Platform.OS),
          )
        }
        style={[styles.action, { flexBasis: dim(144) }]}
        testID="directions"
      />
      <Button
        label={
          !canCharge
            ? t("detail.signInToCharge")
            : single
              ? t("detail.chargeHere")
              : t("charger.scanOrType")
        }
        icon={single || !canCharge ? "bolt" : "scan"}
        onPress={() =>
          !canCharge
            ? router.push("/account")
            : single
              ? router.push(`/charge/${ids[0]}`)
              : router.push("/start")
        }
        style={[styles.action, styles.primaryAction, { flexBasis: dim(168) }]}
        testID="charge"
      />
    </View>
  );

  const report = place && auth.state === "signedIn" && (
    <Pressable
      role="link"
      aria-label={t("report.open")}
      onPress={() =>
        router.push({ pathname: "/report", params: { location: ids[0] } })
      }
      style={styles.link}
      testID="detail-report"
    >
      <Icon name="flag" color={c.text} size={18} />
      <Text
        style={[
          type.strong,
          styles.underline,
          { color: c.text, fontSize: fs(fontSize.sm + 1) },
        ]}
      >
        {t("report.open")}
      </Text>
    </Pressable>
  );

  // Where pinning the buttons would crowd the details (a short window, very large
  // text), they end the details instead. A phone's page gives them a third of its
  // height at most. The card keeps a minimum for the details between its header and
  // the buttons; short of that, the header scrolls with the details too.
  const footerBottom =
    variant === "card" ? space.lg : Math.max(insets.bottom, space.md);
  const footerHeight = space.md + buttonsHeight + footerBottom;
  const pinned =
    variant === "card"
      ? frameHeight === 0 ||
        frameHeight - headerHeight - footerHeight >= CARD_MIN_DETAILS
      : !wide && (frameHeight === 0 || footerHeight <= frameHeight / 3);
  // Switching layouts remounts the moved controls, which drops keyboard focus (web).
  // Note which one has focus as the switch renders, and focus the new copy of it.
  const refocus = useRef<string | null>(null);
  const wasPinned = useRef(pinned);
  if (Platform.OS === "web" && wasPinned.current !== pinned) {
    const active = document.activeElement as HTMLElement | null;
    const id = active?.getAttribute("data-testid");
    refocus.current = id && MOVING.includes(id) ? id : null;
  }
  useLayoutEffect(() => {
    wasPinned.current = pinned;
    const id = refocus.current;
    refocus.current = null;
    if (id) byTestId(id)?.focus();
  }, [pinned]);
  const details = (
    <>
      {body}
      {!pinned && <View style={styles.inlineActions}>{buttons}</View>}
      {report && <View style={styles.report}>{report}</View>}
    </>
  );
  const footer = pinned && buttons && (
    <View
      style={[
        styles.footer,
        {
          backgroundColor: c.surface,
          borderTopColor: c.border,
          paddingBottom: footerBottom,
        },
      ]}
      testID="detail-footer"
    >
      {buttons}
    </View>
  );

  if (variant === "page")
    return (
      <View
        role="main"
        style={[styles.flex, { backgroundColor: c.background }]}
        onLayout={(e) => setFrameHeight(e.nativeEvent.layout.height)}
      >
        <ScrollView
          style={styles.flex}
          contentContainerStyle={styles.pageContent}
        >
          {renderHeader(false)}
          <View
            style={[
              styles.body,
              styles.pageBody,
              { backgroundColor: c.surface },
            ]}
          >
            {details}
          </View>
        </ScrollView>
        {footer}
      </View>
    );
  return (
    <View
      role="region"
      aria-label={place?.name ?? t("detail.title")}
      style={[styles.card, { backgroundColor: c.surface }]}
      onLayout={(e) => setFrameHeight(e.nativeEvent.layout.height)}
      testID="detail-card"
    >
      <ScrollView
        // Web: a control that focus scrolls to stops below the sticky header.
        style={[
          styles.flex,
          pinned && Platform.OS === "web" ? clearOf(headerHeight) : null,
        ]}
        // Native has no CSS `sticky`; there the pinned header is the first child's
        // sticky header (the web copy is styled instead, to keep it mounted).
        stickyHeaderIndices={Platform.OS !== "web" && pinned ? [0] : undefined}
      >
        {renderHeader(pinned)}
        <View style={styles.body}>{details}</View>
      </ScrollView>
      {footer}
    </View>
  );
}

/**
 * Open or closed right now. A closed site where charging is still possible is told
 * neutrally, with a clock in the text colour: nothing is wrong for the driver.
 */
function OpenNow({
  current,
}: {
  current: { state: OpenState; label: string };
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const color =
    current.state === "open"
      ? c.free
      : current.state === "closed"
        ? c.danger
        : c.text;
  return (
    <View style={[styles.status, styles.shrink]} testID="detail-open-now">
      {current.state === "closedCanCharge" ? (
        <Icon name="clock" color={color} size={16} />
      ) : (
        <StatusGlyph
          kind={current.state === "open" ? "free" : "down"}
          color={color}
        />
      )}
      <Text
        style={[
          type.strong,
          styles.shrink,
          { color, fontSize: fs(fontSize.sm) },
        ]}
      >
        {current.label}
      </Text>
    </View>
  );
}

/** The header's close or back button, light on the violet header. */
function HeaderButton({
  icon,
  label,
  onPress,
  color,
  style,
}: {
  icon: "close" | "back";
  label: string;
  onPress: () => void;
  color: string;
  style: object | null;
}) {
  return (
    <Pressable
      role="button"
      aria-label={label}
      onPress={onPress}
      style={[styles.closeHit, style]}
      testID="detail-close"
    >
      <Icon name={icon} color={color} />
    </Pressable>
  );
}

// React Native's style types have no `sticky`; react-native-web passes it through.
const stickyTop = { position: "sticky", top: 0, zIndex: 1 } as object;
// Nor the scroll properties. The scroller keeps the sticky header's height, and room
// for a focus ring, clear above what it scrolls to; the header's controls cancel it.
const underHeader = (header: number) => header + space.sm;
const clearOf = (header: number) =>
  ({ scrollPaddingTop: underHeader(header) }) as object;
const inPadding = (header: number) =>
  ({ scrollMarginTop: -underHeader(header) }) as object;

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  gap: { gap: space.md },
  gapSm: { gap: space.sm },
  exceptions: { paddingTop: space.md, gap: space.xs },
  zoneNote: { paddingTop: space.sm },
  header: {
    paddingHorizontal: space.lg,
    paddingTop: space.md + 2,
    paddingBottom: space.md + 4,
    gap: space.xs,
  },
  headerTop: { flexDirection: "row", alignItems: "center", gap: space.sm },
  name: { letterSpacing: -0.8 },
  close: { borderRadius: radius.pill },
  closeHit: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  body: {
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    paddingBottom: space.lg,
  },
  otherPrices: { paddingTop: space.xs, gap: space.xs },
  connector: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm + 4,
    paddingVertical: space.sm + 2,
    borderBottomWidth: 1,
  },
  plug: {
    width: 40,
    height: 40,
    borderRadius: radius.sm + 2,
    alignItems: "center",
    justifyContent: "center",
  },
  status: { flexDirection: "row", alignItems: "center", gap: space.xs + 2 },
  shrink: { flexShrink: 1 },
  actions: { flexDirection: "row", gap: space.sm + 4, flexWrap: "wrap" },
  action: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: space.md,
  },
  primaryAction: { flexGrow: 1.4 },
  link: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: space.xs + 2,
    minHeight: 44,
  },
  underline: { textDecorationLine: "underline" },
  card: { flex: 1, borderRadius: radius.lg + 6, overflow: "hidden" },
  pageContent: { flexGrow: 1 },
  pageBody: { flexGrow: 1 },
  inlineActions: { paddingTop: space.lg },
  report: { paddingTop: space.md },
  footer: {
    paddingHorizontal: space.lg,
    paddingTop: space.md,
    borderTopWidth: 1,
  },
});
