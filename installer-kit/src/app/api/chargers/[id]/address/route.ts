import { NextResponse } from "next/server";
import { qrSvg } from "@/lib/qr";
import { guarded, type IdContext } from "@/lib/server/route";
import { moveToProjectAddress } from "@/lib/server/service";

/**
 * Move a charger registered by name to the project address, before its first
 * connection only. Its password moves with it, so none is returned.
 */
export const POST = guarded({ write: true }, async (_req, ctx: IdContext) => {
  const result = await moveToProjectAddress((await ctx.params).id);
  return NextResponse.json(
    {
      ...result,
      qr: { url: await qrSvg(result.charger.connectionUrl), password: null },
    },
    { headers: { "Cache-Control": "no-store" } },
  );
});
