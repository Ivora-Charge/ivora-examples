import Link from "next/link";
import { notFound } from "next/navigation";
import { CrumbName } from "@/app/ui/shell-breadcrumbs";
import { requireRole } from "@/lib/server/auth";
import { DRIVER_FALLBACK_NAME, sentenceName } from "@/lib/server/env";
import { loadDriverName } from "@/lib/server/driver-name";
import { getChargers, loadCharger } from "@/lib/server/chargers";
import { qrBase, qrSvg } from "@/lib/server/qr";
import { stickerUrl } from "@/lib/server/qr-base";
import { PrintButton } from "./print-button";

export const metadata = { title: "QR stickers" };

/**
 * One sticker per connector, to print. Each QR code is <your domain>/c/<code>: never an
 * Ivora or hosting-provider address, and refused until that domain is set.
 */
export default async function Page({
  params,
}: {
  params: Promise<{ key: string }>;
}) {
  const me = await requireRole("viewer");
  const { key } = await params;
  const r = await loadCharger(getChargers(), me, key);
  if (!r.ok)
    return (
      <p className="error" role="alert">
        {r.error}
      </p>
    );
  const c = r.charger;
  if (!c) notFound();
  const base = await qrBase();
  const back = (
    <p className="no-print">
      <CrumbName path={`/chargers/${c.key}`} label={c.label} />
      <Link href={`/chargers/${c.key}`}>← {c.label}</Link>
    </p>
  );
  if (!base.ok)
    return (
      <>
        {back}
        <h1>QR stickers</h1>
        <p className="error" role="alert">
          Stickers can&apos;t be printed yet. {base.reason}
        </p>
      </>
    );
  // Who drivers pay, as the charge page names it: the saved business name in live
  // mode, never the template brand or the staff placeholder.
  const payee = await loadDriverName(me.operatorId);
  const driverName = sentenceName(payee ?? DRIVER_FALLBACK_NAME);
  const coded = c.connectors.filter((k) => k.code);
  const stickers = await Promise.all(
    coded.map(async (k) => {
      const url = stickerUrl(base.base, k.code!);
      return { ...k, url, svg: await qrSvg(url) };
    }),
  );
  return (
    <>
      {back}
      <h1 className="no-print">QR stickers: {c.label}</h1>
      {base.demo && (
        <p className="notice no-print" role="note">
          Demo stickers point at this demo&apos;s own address and are marked
          &quot;Demo, not for printing&quot;.
        </p>
      )}
      {!payee && (
        <p className="notice no-print" role="note">
          Set your business name in{" "}
          <Link href="/onboarding?step=company">Company details</Link> or
          OPERATOR_NAME; drivers can&apos;t pay until it is set.
        </p>
      )}
      {stickers.length === 0 ? (
        <p className="muted">
          No sticker codes yet. Create them on the charger&apos;s page.
        </p>
      ) : (
        <>
          <p className="no-print">
            <PrintButton />
          </p>
          <div className="stickers">
            {stickers.map((s) => (
              <article
                key={s.code}
                className="sticker"
                aria-label={`Sticker for connector ${s.number}`}
              >
                <p className="sticker-title">Scan to charge</p>
                {/* Generated on the server from our own URL; contains only SVG shapes. */}
                <div
                  className="sticker-qr"
                  role="img"
                  aria-label={`QR code for ${s.url}`}
                  dangerouslySetInnerHTML={{ __html: s.svg }}
                />
                <p className="sticker-connector">Connector {s.number}</p>
                <p className="sticker-name">
                  {driverName} · {c.label}
                </p>
                <p className="sticker-code">Code {s.code}</p>
                <p className="sticker-url">{s.url}</p>
                {base.demo && (
                  <p className="sticker-demo">Demo, not for printing</p>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </>
  );
}
