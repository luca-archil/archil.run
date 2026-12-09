import { config } from "./config.js";

export interface RepoRef {
  owner: string;
  repo: string;
  /** Canonical store key: "owner/repo", lowercased. */
  key: string;
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;

/** Accepts https://github.com/o/r(.git)(/...), github.com/o/r, git@github.com:o/r.git, or o/r. */
export function parseRepo(input: string): RepoRef {
  let s = input.trim();
  s = s.replace(/^git@github\.com:/i, "");
  s = s.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
  s = s.replace(/[?#].*$/, "");
  const [owner, rawRepo] = s.split("/");
  const repo = (rawRepo ?? "").replace(/\.git$/i, "");
  if (!owner || !repo || !SEGMENT.test(owner) || !SEGMENT.test(repo) || repo === "." || repo === "..") {
    throw new Error(`Not a GitHub repo: ${input}`);
  }
  return { owner, repo, key: `${owner}/${repo}`.toLowerCase() };
}

export interface RepoMeta {
  fullName: string;
  defaultBranch: string;
  sizeKb: number;
  private: boolean;
  stars: number;
  description: string | null;
  language: string | null;
  license: string | null;
}

async function gh(path: string) {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "archil-run",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (config.githubToken) headers.Authorization = `Bearer ${config.githubToken}`;
  const res = await fetch(`https://api.github.com${path}`, { headers });
  if (res.status === 404) throw new UserFacingError("Repo not found (or it's private: only public repos are supported).");
  if (res.status === 403 || res.status === 429) throw new UserFacingError("GitHub rate limit hit. Try again in a minute.");
  if (!res.ok) throw new Error(`GitHub API ${path}: ${res.status}`);
  return res.json();
}

/** An error whose message is safe and friendly to show in the UI. */
export class UserFacingError extends Error {}

export async function getRepoMeta(ref: RepoRef): Promise<RepoMeta> {
  const j = await gh(`/repos/${ref.owner}/${ref.repo}`);
  return {
    fullName: j.full_name,
    defaultBranch: j.default_branch,
    sizeKb: j.size,
    private: j.private,
    stars: j.stargazers_count,
    description: j.description,
    language: j.language,
    license: j.license?.spdx_id ?? null,
  };
}

export async function getHeadSha(ref: RepoRef, branch: string): Promise<string> {
  const j = await gh(`/repos/${ref.owner}/${ref.repo}/commits/${encodeURIComponent(branch)}`);
  return j.sha;
}

/** README as raw markdown (capped). Null if the repo has none. */
export async function getReadme(ref: RepoRef, maxBytes = 24_000): Promise<string | null> {
  const headers: Record<string, string> = { Accept: "application/vnd.github.raw+json", "User-Agent": "archil-run" };
  if (config.githubToken) headers.Authorization = `Bearer ${config.githubToken}`;
  const res = await fetch(`https://api.github.com/repos/${ref.owner}/${ref.repo}/readme`, { headers });
  if (!res.ok) return null;
  return (await res.text()).slice(0, maxBytes);
}

/** A file at a commit via raw.githubusercontent.com (doesn't count against the API rate limit). */
export async function getRawFile(ref: RepoRef, sha: string, path: string, maxBytes = 16_000): Promise<string | null> {
  const res = await fetch(`https://raw.githubusercontent.com/${ref.owner}/${ref.repo}/${sha}/${path}`, {
    headers: { "User-Agent": "archil-run" },
  });
  if (!res.ok) return null;
  return (await res.text()).slice(0, maxBytes);
}

export interface TopEntry {
  name: string;
  type: "file" | "dir";
}

export async function listTopLevel(ref: RepoRef, sha: string): Promise<TopEntry[]> {
  const j = await gh(`/repos/${ref.owner}/${ref.repo}/contents?ref=${sha}`);
  return (Array.isArray(j) ? j : []).map((e: { name: string; type: string }) => ({ name: e.name, type: e.type === "dir" ? "dir" : "file" }));
}
