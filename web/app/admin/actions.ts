"use server";

import { refresh } from "next/cache";
import { isAdmin, viewer } from "@/auth";
import { internal } from "@/lib/orchestrator";

export async function setKillSwitch(on: boolean, endLive: boolean) {
  if (!isAdmin(await viewer())) throw new Error("forbidden");
  await internal("/internal/killswitch", { method: "POST", body: { on, endLive } });
  refresh();
}
