/**
 * Refresh when the repo changes. On a visit, check HEAD (cached HEAD_CACHE_SEC). If it moved and the last
 * refresh was over REFRESH_MIN_INTERVAL_SEC ago, set the repo up again on a new Archil disk (the caller runs this
 * after its response, with `after()`); visitors keep the old disk ("a few commits behind") until the record swaps.
 * The old disk goes on the retired list and the sweep deletes it (ownership-checked) once no live session mounts it.
 */
import { config, killSwitchOn } from "./config";
import { getHeadSha, type RepoRef } from "./github";
import { kv } from "./kv";
import { store } from "./store";
import { isDiskWarming, warmupDisk } from "./serverless/warmup";

/** Returns a promise for the background refresh when one starts (await it to keep the function alive). */
export async function maybeRefresh(ref: RepoRef): Promise<{ state: "fresh" | "behind" | "refreshing" | "skip"; work?: Promise<unknown> }> {
  const repo = await store.getRepo(ref.key);
  const s = repo?.serverless;
  if (!repo || s?.status !== "ready" || !s.manifest || (await killSwitchOn())) return { state: "skip" };
  if (await isDiskWarming(ref.key)) return { state: "refreshing" };

  let head = repo.head;
  if (!head || Date.now() - head.at > config.headCacheSec * 1000) {
    head = { sha: await getHeadSha(ref, s.manifest.defaultBranch), at: Date.now() };
    await store.patchRepo(ref.key, { head });
  }
  if (head.sha === s.manifest.sha) return { state: "fresh" };

  const last = repo.lastRefreshAt ? Date.parse(repo.lastRefreshAt) : 0;
  if (Date.now() - last < config.refreshMinIntervalSec * 1000) return { state: "behind" };

  const day = `refreshes:${new Date().toISOString().slice(0, 10)}`;
  if ((await kv().count(day)) >= config.refreshesPerDay) return { state: "behind" };
  await Promise.all([kv().incr(day, 2 * 86400), store.patchRepo(ref.key, { lastRefreshAt: new Date().toISOString() })]);
  const work = warmupDisk(ref, { gallery: true }).catch((e) => console.error(`refresh ${ref.key} failed:`, e.message));
  return { state: "refreshing", work };
}
