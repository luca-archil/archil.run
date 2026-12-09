import { sweep } from "@/src/core/serverless/session";

export const maxDuration = 300;

/**
 * Vercel Cron (vercel.json, every minute): end idle and over-time sessions, delete scratch disks whose session is gone,
 * delete retired repo disks. Works only from our own records. Vercel sends `Authorization: Bearer $CRON_SECRET`.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json(await sweep());
}
