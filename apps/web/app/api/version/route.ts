import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/** The build this server is running; the embed compares it with its own. */
export function GET() {
  return NextResponse.json(
    { build: process.env.DIALOG_BUILD ?? "" },
    { headers: { "Cache-Control": "no-store" } },
  );
}
