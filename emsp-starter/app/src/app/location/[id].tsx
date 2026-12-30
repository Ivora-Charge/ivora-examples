import { router, useLocalSearchParams } from "expo-router";
import { ChargerDetail } from "../../components/ChargerDetail";
import { routeIds } from "../../lib/place";
import { recall } from "../../lib/recent";

/**
 * A place's page on phones (wide screens show it as a card beside the map). The link
 * names location IDs only: the first member's, and the others in `also`. A place's own
 * ID changes between searches, so it is never in a link.
 */
export default function LocationPage() {
  const { id, also } = useLocalSearchParams<{ id: string; also?: string }>();
  return (
    <ChargerDetail
      ids={routeIds(id, also)}
      summary={recall(id)}
      variant="page"
      onClose={() => (router.canGoBack() ? router.back() : router.replace("/"))}
    />
  );
}
