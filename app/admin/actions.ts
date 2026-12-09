"use server";

import { refresh } from "next/cache";
import { isAdmin, viewer } from "@/auth";
import { setKillSwitch as setKs } from "@/src/core/config";
import { endSession } from "@/src/core/serverless/session";
import { store } from "@/src/core/store";

export async function setKillSwitch(on: boolean, endLive: boolean) {
  if (!isAdmin(await viewer())) throw new Error("forbidden");
  await setKs(on);
  if (on && endLive) for (const id of await store.liveIds()) await endSession(id, "shutdown").catch(() => {});
  refresh();
}
