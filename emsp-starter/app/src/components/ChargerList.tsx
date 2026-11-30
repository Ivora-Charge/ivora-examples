import { StyleSheet, Text, View } from "react-native";
import { i18n, t, tn } from "../i18n";
import { chargersOf, evseIdParts, spokenEvseId } from "../lib/place";
import { present } from "../lib/present";
import { evseKind } from "../lib/status";
import type { EvseDetail, LocationDetail } from "../lib/types";
import {
  fontSize,
  radius,
  space,
  type,
  useScale,
  useTheme,
  type Palette,
} from "../theme";
import { Button } from "./Controls";
import { Icon, StatusGlyph } from "./Icon";

const p = present(i18n);

/** From this many chargers, rows are grouped under their tariff's price. */
export const GROUP_FROM = 6;

const statusColor = (kind: ReturnType<typeof evseKind>, c: Palette) =>
  kind === "free"
    ? c.free
    : kind === "busy"
      ? c.busy
      : kind === "down"
        ? c.danger
        : c.muted;

/** One charger as the sub-list shows it. */
export type Row = {
  locationId: string;
  evse: EvseDetail;
  /** From 1 in the operator's order across the place. */
  ordinal: number;
  /** Chargers before this location's own, for the confirm screen's numbering. */
  base: number;
  /** The charger's own price now, one line; empty when the CPO shares none. */
  price: string;
  /** Rows with one tariff share it. */
  tariffKey: string;
};

/** The price of a charger's first priced connector, as one line, and its tariff. */
function priceOfEvse(e: EvseDetail): { line: string; key: string } {
  const priced = e.connectors.find((x) => x.price)?.price;
  if (!priced) return { line: "", key: "" };
  const d = p.detailPrice(priced);
  return {
    line: [d.amount, ...d.tiers, d.session].filter(Boolean).join(", "),
    key: `${priced.currency}|${priced.tariffId}`,
  };
}

/** Every charger of the loaded locations, in the operator's order. */
export function rowsOf(locations: LocationDetail[]): Row[] {
  const members = locations.map((l) => ({
    locationId: l.id,
    evses: l.evses,
  }));
  const flat = chargersOf(members);
  let i = 0;
  return locations.flatMap((l) => {
    const base = i;
    return l.evses.map((evse) => {
      const c = flat[i++];
      const price = priceOfEvse(evse);
      return {
        locationId: l.id,
        evse,
        ordinal: c.ordinal,
        base,
        price: price.line,
        tariffKey: price.key,
      };
    });
  });
}

/** An EVSE ID in mono, its distinguishing end in bold. */
export function EvseIdText({
  id,
  siblings,
  size,
  color,
  emphasis,
}: {
  id: string;
  siblings?: string[];
  size: number;
  color: string;
  emphasis?: string;
}) {
  const { head, tail } = evseIdParts(id, siblings);
  return (
    <Text
      style={[type.mono, { color, fontSize: size }]}
      selectable
      aria-label={spokenEvseId(id)}
      testID="evse-id"
    >
      {head}
      <Text
        style={[styles.tail, { color: emphasis ?? color }]}
        testID="evse-id-end"
      >
        {tail}
      </Text>
    </Text>
  );
}

/**
 * A place's chargers, one row each: what tells it apart (the operator's reference, or
 * its number in the operator's order, which is ours and never written as a reference),
 * its EVSE ID with the end that differs in bold, plug and power, status, its own price
 * now and how to charge there. Many chargers with different tariffs are grouped by
 * tariff. Chargers the operator does not label are picked by scanning or typing the
 * ID printed on them; "Charge here" is then the quieter way.
 */
export function ChargerList({
  locations,
  level,
  onCharge,
  onScan,
  signedIn,
}: {
  locations: LocationDetail[];
  level: 2 | 3;
  onCharge: (row: Row) => void;
  onScan: () => void;
  signedIn: boolean;
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const rows = rowsOf(locations);
  const ids = rows.flatMap((r) => (r.evse.evse_id ? [r.evse.evse_id] : []));
  const unlabelled = rows.some((r) => !r.evse.physical_reference);
  // Chargers to tell apart, and no label from the operator on some: scan or type.
  const needsId = unlabelled && rows.length > 1;
  const tariffs = [...new Set(rows.map((r) => r.tariffKey))];
  const grouped = rows.length >= GROUP_FROM && tariffs.length > 1;
  const row = (r: Row) => (
    <ChargerRow
      key={`${r.locationId}/${r.evse.uid}`}
      row={r}
      siblings={ids}
      quiet={needsId}
      onCharge={() => onCharge(r)}
    />
  );
  return (
    <View>
      {needsId && (
        <View style={styles.hint} testID="charger-hint">
          <Text
            style={[type.body, { color: c.text, fontSize: fs(fontSize.md) }]}
          >
            {t("charger.noLabelHint")}
          </Text>
          <Button
            label={
              signedIn ? t("charger.scanOrType") : t("detail.signInToCharge")
            }
            icon={signedIn ? "scan" : "bolt"}
            onPress={onScan}
            testID="charger-scan"
          />
        </View>
      )}
      <View role="list">
        {grouped
          ? tariffs.map((key) => {
              const group = rows.filter((r) => r.tariffKey === key);
              return (
                <View key={key || "none"} role="group">
                  <View style={[styles.group, { backgroundColor: c.tint }]}>
                    <Text
                      role="heading"
                      aria-level={level + 1}
                      style={[
                        type.strong,
                        { color: c.text, fontSize: fs(fontSize.sm + 1) },
                      ]}
                      testID="charger-group"
                    >
                      {[
                        group[0].price || t("charger.priceUnknown"),
                        tn("charger.groupCount", group.length),
                      ].join(" · ")}
                    </Text>
                  </View>
                  {group.map(row)}
                </View>
              );
            })
          : rows.map(row)}
      </View>
    </View>
  );
}

function ChargerRow({
  row,
  siblings,
  quiet,
  onCharge,
}: {
  row: Row;
  siblings: string[];
  quiet: boolean;
  onCharge: () => void;
}) {
  const { c } = useTheme();
  const { fs } = useScale();
  const e = row.evse;
  const kind = evseKind(e.status);
  const col = statusColor(kind, c);
  const connectors = e.connectors
    .map((x) =>
      t("detail.connector", {
        standard: p.connector(x.standard),
        power: i18n.kw(x.max_power_kw),
      }),
    )
    .join(" + ");
  // The operator's reference when it has one; else our number, worded as ours.
  const title = e.physical_reference
    ? t("charger.reference", { reference: e.physical_reference })
    : t("charger.ordinal", { n: i18n.number(row.ordinal) });
  const down = kind === "down" || e.status === "REMOVED";
  return (
    <View
      role="listitem"
      aria-label={t("charger.aria", {
        label: title,
        connectors,
        status: p.status(kind),
        id: e.evse_id ? spokenEvseId(e.evse_id) : e.uid,
      })}
      style={[styles.row, { borderBottomColor: c.border }]}
      testID="charger"
    >
      <View style={styles.head}>
        <View style={[styles.plug, { backgroundColor: c.tint }]}>
          <Icon name="plug" color={c.primary} size={20} />
        </View>
        <View style={styles.flex}>
          <Text
            style={[type.strong, { color: c.text, fontSize: fs(fontSize.md) }]}
            testID="charger-title"
          >
            {title}
            {e.floor_level ? (
              <Text
                style={[
                  type.body,
                  { color: c.muted, fontSize: fs(fontSize.sm) },
                ]}
              >
                {` · ${t("detail.floor", { floor: e.floor_level })}`}
              </Text>
            ) : null}
          </Text>
          <EvseIdText
            id={e.evse_id ?? e.uid}
            siblings={siblings}
            size={fs(fontSize.sm)}
            color={c.muted}
            emphasis={c.text}
          />
        </View>
      </View>
      <View style={styles.facts}>
        <Text
          style={[type.body, { color: c.text, fontSize: fs(fontSize.md) }]}
          testID="charger-connectors"
        >
          {connectors}
        </Text>
        <View style={styles.status}>
          <StatusGlyph kind={kind} color={col} />
          <Text
            style={[type.strong, { color: col, fontSize: fs(fontSize.sm) }]}
          >
            {p.status(kind)}
          </Text>
        </View>
      </View>
      <View style={styles.foot}>
        <Text
          style={[
            row.price ? type.strong : type.body,
            styles.price,
            {
              color: row.price ? c.text : c.muted,
              fontSize: fs(fontSize.md),
            },
          ]}
          testID="charger-price"
        >
          {row.price || t("charger.priceUnknown")}
        </Text>
        {!down && (
          <Button
            label={t("charger.chargeHere")}
            icon="bolt"
            variant={quiet ? "secondary" : "primary"}
            onPress={onCharge}
            style={styles.charge}
            testID="charger-charge"
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  hint: { gap: space.sm + 2, paddingBottom: space.md },
  group: {
    paddingHorizontal: space.sm + 2,
    paddingVertical: space.xs + 2,
    marginTop: space.sm,
    borderRadius: radius.sm,
  },
  row: {
    gap: space.xs + 2,
    paddingVertical: space.sm + 4,
    borderBottomWidth: 1,
  },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm + 4 },
  plug: {
    width: 40,
    height: 40,
    borderRadius: radius.sm + 2,
    alignItems: "center",
    justifyContent: "center",
  },
  tail: { fontWeight: "700" },
  facts: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    columnGap: space.sm + 4,
  },
  status: { flexDirection: "row", alignItems: "center", gap: space.xs + 2 },
  foot: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
  },
  price: { flexShrink: 1, minWidth: 0 },
  charge: { minHeight: 48, paddingHorizontal: space.md },
});
