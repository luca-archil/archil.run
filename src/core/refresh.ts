/**
 * Refresh when the repo changes (SPEC §6). On a visit, check HEAD (cached HEAD_CACHE_SEC). If it moved and the last
 * refresh was over REFRESH_MIN_INTERVAL_SEC ago, set the repo up again IN THE BACKGROUND on a new Archil disk; visitors
 * keep the old disk ("a few commits behind") until the record swaps. The old disk goes on the retired list and gcDisks
 * deletes it (ownership-checked) once no live session mounts it.
 */
import { destroyOwned } from "./archil.js";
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

/**
 * Legacy: delete golden sandboxes from the old fork-per-visitor design once retired. Uses only our stored IDs, through
 * destroyOwned (which re-checks the live name and app label). Nothing creates goldens any more.
 */
export async function gcRetiredGoldens(): Promise<number> {
  let n = 0;
  const liveForkParents = new Set(store.liveOwned().filter((o) => o.role === "session").map((o) => o.parentId));
  for (const repo of store.listRepos()) {
    const retired = repo.retiredGoldens ?? [];
    if (!retired.length) continue;
    const keep: string[] = [];
    for (const id of retired) {
      if (liveForkParents.has(id)) {
        keep.push(id);
        continue;
      }
      try {
        await destroyOwned(id);
        n++;
      } catch (e) {
        console.error(`gc golden ${id} failed:`, (e as Error).message);
        keep.push(id);
      }
    }
    store.patchRepo(repo.key, { retiredGoldens: keep });
  }
  return n;
}

/**
 * One-time move off the fork design: each repo's recorded golden sandbox goes on its retired list (and the golden
 * fields are cleared), so gcRetiredGoldens deletes it. Only IDs from our own records; nothing is listed.
 */
export function retireLegacyGoldens(): number {
  let n = 0;
  for (const r of store.listRepos()) {
    if (!r.goldenSandboxId) continue;
    store.patchRepo(r.key, {
      retiredGoldens: [...(r.retiredGoldens ?? []), r.goldenSandboxId],
      goldenSandboxId: undefined,
      goldenName: undefined,
      checkpoint: undefined,
    });
    n++;
  }
  return n;
}
