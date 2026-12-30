/** Shown only when DEMO_STRIP_URL is set; see src/lib/sample-strip.ts. */
export default function SampleStrip({ url }: { url: string | null }) {
  if (!url) return null;
  return (
    <aside className="sample-strip" aria-label="About this app">
      This is a sample app from Ivora. Put your own brand on it:{" "}
      <a href={url}>talk to us</a>
    </aside>
  );
}
