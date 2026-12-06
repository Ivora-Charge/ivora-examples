import { router, useLocalSearchParams } from "expo-router";
import { useCallback, useMemo } from "react";
import { GuestCharge } from "../../components/GuestCharge";
import { linkTokenFrom } from "../../lib/guest";

/**
 * A guest's charge, `/c/<charge id>`: the card step, the start, the live figures, the
 * stop and the receipt in one place. Stripe's page sends the guest back here with
 * `?card=return` (or `?card=back`). A charge link has its token after the `#`, which
 * browsers send to no server; it is read here and sent as a header by the page itself.
 */
export default function GuestChargePage() {
  const { id, card } = useLocalSearchParams<{ id: string; card?: string }>();
  const link = useMemo(
    () => linkTokenFrom(globalThis.location?.hash),
    // The address's fragment is read once per charge page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );
  const seen = useCallback(() => router.setParams({ card: undefined }), []);
  return (
    <GuestCharge id={id} link={link} returned={card} onReturnSeen={seen} />
  );
}
