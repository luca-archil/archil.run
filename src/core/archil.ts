/**
 * Archil client + the OWNERSHIP GUARD.
 *
 * SAFETY RULE (see NOTES.md): the Archil workspace is shared with other people's agents. Code in this
 * project may only stop/pause/delete/modify sandboxes it created itself. Every mutating call on an
 * existing sandbox goes through `owned()`, which requires:
 *   1. the sandbox ID was recorded in our store at creation time (never discovered by listing),
 *   2. the record isn't marked deleted,
 *   3. the live sandbox still has our name prefix and `app` label, and its name matches the record.
 * Never call `archil.sandboxes.list()` to choose targets for a mutating call.
 */
import { Archil, type CreateSandboxRequest, type Disk, type Sandbox, type SandboxForkOptions } from "disk";
import { config, requireArchil } from "./config.js";
import { store, type OwnedDiskRole, type OwnedRole } from "./store.js";

export const NAME_PREFIX = "ar-";
export const APP_LABEL = "archil-run";

let client: Archil | undefined;
export function archil(): Archil {
  if (!client) {
    requireArchil();
    client = new Archil({ apiKey: config.archilApiKey, region: config.archilRegion });
  }
  return client;
}

export class OwnershipError extends Error {}

/** Sandbox names: ar-<role>-<slug>-<rand>, max 63 chars, [a-z0-9-]. */
export function sandboxName(role: string, slug: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const clean = slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const head = `${NAME_PREFIX}${role}-`;
  const room = 63 - head.length - rand.length - 1;
  return `${head}${clean.slice(0, room).replace(/-$/, "")}-${rand}`;
}

export function repoLabel(repoKey: string): string {
  return repoKey.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 63);
}

function record(sb: Sandbox, role: OwnedRole, repo: string, parentId?: string) {
  store.addOwned({ id: sb.id, name: sb.name, role, repo, parentId, createdAt: new Date().toISOString() });
}

export async function createOwnedSandbox(
  role: OwnedRole,
  repo: string,
  req: Omit<CreateSandboxRequest, "name" | "labels"> & { name: string; labels?: Record<string, string> },
): Promise<Sandbox> {
  if (!req.name.startsWith(NAME_PREFIX)) throw new OwnershipError(`name must start with ${NAME_PREFIX}`);
  const sb = await archil().sandboxes.create({
    ...req,
    labels: { ...req.labels, app: APP_LABEL, role, repo: repoLabel(repo) },
  });
  record(sb, role, repo);
  return sb;
}

/** Fetch a sandbox we own, verifying ownership. Throws OwnershipError otherwise. */
export async function owned(id: string): Promise<Sandbox> {
  const rec = store.getOwned(id);
  if (!rec) throw new OwnershipError(`REFUSING: sandbox ${id} was not created by archil.run`);
  if (rec.deletedAt) throw new OwnershipError(`REFUSING: sandbox ${id} is already recorded as deleted`);
  const sb = await archil().sandboxes.get(id);
  assertLiveMatches(sb, rec.name);
  return sb;
}

function assertLiveMatches(sb: Sandbox, expectedName: string) {
  if (sb.name !== expectedName || !sb.name.startsWith(NAME_PREFIX) || sb.labels?.app !== APP_LABEL) {
    throw new OwnershipError(
      `REFUSING: sandbox ${sb.id} (${sb.name}) does not match our record (${expectedName}) or lacks app=${APP_LABEL}`,
    );
  }
}

/** Re-verify an in-hand Sandbox object before mutating it. */
export function assertOwned(sb: Sandbox) {
  const rec = store.getOwned(sb.id);
  if (!rec || rec.deletedAt) throw new OwnershipError(`REFUSING: sandbox ${sb.id} (${sb.name}) is not ours`);
  assertLiveMatches(sb, rec.name);
}

export async function forkOwned(
  source: Sandbox,
  role: OwnedRole,
  repo: string,
  opts: SandboxForkOptions & { name: string },
): Promise<Sandbox> {
  assertOwned(source);
  if (!opts.name.startsWith(NAME_PREFIX)) throw new OwnershipError(`name must start with ${NAME_PREFIX}`);
  const fork = await source.fork({
    ...opts,
    labels: { ...source.labels, ...opts.labels, app: APP_LABEL, role, repo: repoLabel(repo) },
  });
  record(fork, role, repo, source.id);
  return fork;
}

/** Stop (if needed) and delete a sandbox we own. Idempotent for already-gone sandboxes. */
export async function destroyOwned(id: string): Promise<void> {
  let sb: Sandbox;
  try {
    sb = await owned(id);
  } catch (e) {
    if ((e as { status?: number }).status === 404) {
      store.markDeleted(id);
      return;
    }
    throw e;
  }
  if (["running", "paused", "pending", "pausing"].includes(sb.status)) {
    await sb.stop();
  }
  await sb.delete();
  store.markDeleted(id);
}

export async function stopOwned(id: string): Promise<Sandbox> {
  const sb = await owned(id);
  if (sb.status !== "stopped") await sb.stop();
  return sb;
}

// ---------- disks (serverless mode) ----------
// Same rule as sandboxes: create → record the ID immediately → only ever mutate/delete recorded IDs,
// after re-checking the live name. Never list disks to choose targets.

/** Disk names: ar-<role>-<slug>-<rand>. */
export const diskName = sandboxName;

export async function createOwnedDisk(role: OwnedDiskRole, repo: string, name: string, rootUid?: number): Promise<Disk> {
  if (!name.startsWith(NAME_PREFIX)) throw new OwnershipError(`name must start with ${NAME_PREFIX}`);
  const req: Record<string, unknown> = { name };
  if (rootUid !== undefined) req.rootAttrs = { uid: rootUid, gid: rootUid, mode: 0o755 };
  const { disk } = await archil().disks.create(req as never);
  store.addOwnedDisk({ id: disk.id, name: disk.name, role, repo, createdAt: new Date().toISOString() });
  if (disk.name !== name) throw new OwnershipError(`created disk ${disk.id} has unexpected name ${disk.name}`);
  return disk;
}

/** Throws unless the disk ID is one we recorded, not yet deleted. (No API call: exec only needs the ID.) */
export function assertOwnedDiskId(id: string) {
  const rec = store.getOwnedDisk(id);
  if (!rec || rec.deletedAt || !rec.name.startsWith(NAME_PREFIX)) throw new OwnershipError(`REFUSING: disk ${id} is not an archil.run disk`);
}

/** Delete a disk we own. Re-checks the live name first. Idempotent for already-gone disks. */
export async function destroyOwnedDisk(id: string): Promise<void> {
  assertOwnedDiskId(id);
  const rec = store.getOwnedDisk(id)!;
  let d: Disk;
  try {
    d = await archil().disks.get(id);
  } catch (e) {
    if ((e as { status?: number }).status === 404 || /not found|404/i.test((e as Error).message)) {
      store.markDiskDeleted(id);
      return;
    }
    throw e;
  }
  if (d.name !== rec.name) throw new OwnershipError(`REFUSING: disk ${id} is named ${d.name}, our record says ${rec.name}`);
  await d.delete();
  store.markDiskDeleted(id);
}
