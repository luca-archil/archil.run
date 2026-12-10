import "server-only";
/** Server-side data for pages and routes (reads the store directly; nothing here reaches the browser). */
import { cacheLife } from "next/cache";
import { parseRepo } from "@/src/core/github";
import { adminView, compareView, galleryView, repoView, statsView, yourReposView } from "@/src/core/views";
import type { Compare, GalleryItem, RepoView, Stats, YourRepo } from "./types";

export const getRepo = async (owner: string, repo: string) => (await repoView(parseRepo(`${owner}/${repo}`))) as RepoView;
// Gallery, stats and compare read many records; cache them briefly (30 s stale, revalidated every second at most).
export async function getGallery() {
  "use cache";
  cacheLife("seconds");
  return (await galleryView()) as GalleryItem[];
}
export async function getStats() {
  "use cache";
  cacheLife("seconds");
  return (await statsView()) as Stats;
}
export async function getCompare() {
  "use cache";
  cacheLife("seconds");
  return (await compareView()) as Compare;
}
export const getAdmin = adminView;
/** Per person, so never cached across visitors. */
export const getYourRepos = (user: string) => yourReposView(user) as Promise<YourRepo[]>;
