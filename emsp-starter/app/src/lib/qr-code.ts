import qrcode from "qrcode-generator";

/** Quiet zone around a QR code, in modules (the standard asks for four). */
export const QUIET = 4;

/**
 * A QR code for `text` as one SVG path, in module units (`size` modules a side, quiet
 * zone included): the dark modules as 1 by 1 squares, run by run. Error correction M,
 * the smallest version that holds the text. Made on the device; the link goes nowhere.
 */
export function qrPath(text: string): { size: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) {
        c++;
        continue;
      }
      const start = c;
      while (c < n && qr.isDark(r, c)) c++;
      d += `M${start + QUIET} ${r + QUIET}h${c - start}v1h-${c - start}z`;
    }
  }
  return { size: n + 2 * QUIET, d };
}
