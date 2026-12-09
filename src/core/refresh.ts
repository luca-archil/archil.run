/**
 * Refresh when the repo changes. On a visit, check HEAD (cached HEAD_CACHE_SEC). If it moved and the last
 * refresh was over REFRESH_MIN_INTERVAL_SEC ago, set the repo up again IN THE BACKGROUND on a new Archil disk; visitors
 * keep the old disk ("a few commits behind") until the record swaps. The old disk goes on the retired list and gcDisks
 * deletes it (ownership-checked) once no live session mounts it.
 */
import { config } from "./config.js";
import { getHeadSha, type RepoRef } from "./github.js";
import { store } from "./store.js";
import { isDiskWarming, warmupDisk } from "./serverless/warmup.js";

export async function maybeRefresh(ref: RepoRef): Promise<"fresh" | "behind" | "refreshing" | "skip"> {
  const repo = store.getRepo(ref.key);
  const s = repo?.serverless;
  if (!repo || s?.status !== "ready" || !s.manifest || config.killSwitch) return "skip";
  if (isDiskWarming(ref.key)) return "refreshing";

  let head = repo.head;
  if (!head || Date.now() - head.at > config.headCacheSec * 1000) {
    head = { sha: await getHeadSha(ref, s.manifest.defaultBranch), at: Date.now() };
    store.patchRepo(ref.key, { head });
  }
  if (head.sha === s.manifest.sha) return "fresh";

  const last = repo.lastRefreshAt ? Date.parse(repo.lastRefreshAt) : 0;
  if (Date.now() - last < config.refreshMinIntervalSec * 1000) return "behind";

  store.patchRepo(ref.key, { lastRefreshAt: new Date().toISOString() });
  void warmupDisk(ref, { gallery: true }).catch((e) => console.error(`refresh ${ref.key} failed:`, e.message));
  return "refreshing";
}

