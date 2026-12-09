/**
 * Archil client + the OWNERSHIP GUARD.
 *
 * SAFETY RULE: the Archil workspace is shared with other people's work. archil.run creates only disks (and short-lived
 * exec VMs that end on their own). It may only delete or modify disks it created itself:
 *   1. the disk ID was recorded in our store at creation time (never discovered by listing),
 *   2. the record isn't marked deleted and has our name prefix,
 *   3. before deleting, the live disk's name still matches the record.
 * Never list disks to choose targets. archil.run creates no sandboxes.
 * The state disk (ARCHIL_STATE_DISK_ID, role "state"), where these records live, is never deleted by code.
 */
import { Archil, type Disk } from "disk";
import { config, requireArchil } from "./config";
import { stateDiskId } from "./kv";
import { store, type OwnedDiskRole } from "./store";

export const NAME_PREFIX = "ar-";

let client: Archil | undefined;
export function archil(): Archil {
  if (!client) {
    requireArchil();
    client = new Archil({ apiKey: config.archilApiKey, region: config.archilRegion });
  }
  return client;
}

export class OwnershipError extends Error {}

/** Disk names: ar-<role>-<slug>-<rand>, max 63 chars, [a-z0-9-]. */
export function diskName(role: string, slug: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  const clean = slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const head = `${NAME_PREFIX}${role}-`;
  const room = 63 - head.length - rand.length - 1;
  return `${head}${clean.slice(0, room).replace(/-$/, "")}-${rand}`;
}

export async function createOwnedDisk(role: OwnedDiskRole, repo: string, name: string, opts: { rootUid?: number; session?: string } = {}): Promise<Disk> {
  if (!name.startsWith(NAME_PREFIX)) throw new OwnershipError(`name must start with ${NAME_PREFIX}`);
  const req: Record<string, unknown> = { name };
  if (opts.rootUid !== undefined) req.rootAttrs = { uid: opts.rootUid, gid: opts.rootUid, mode: 0o755 };
  const { disk } = await archil().disks.create(req as never);
  await store.addOwnedDisk({ id: disk.id, name: disk.name, role, repo, session: opts.session, createdAt: new Date().toISOString() });
  if (disk.name !== name) throw new OwnershipError(`created disk ${disk.id} has unexpected name ${disk.name}`);
  return disk;
}

/** Throws unless the disk ID is one we recorded, not yet deleted. (No API call: exec only needs the ID.) */
export async function assertOwnedDiskId(id: string) {
  const rec = await store.getOwnedDisk(id);
  if (!rec || rec.deletedAt || !rec.name.startsWith(NAME_PREFIX)) throw new OwnershipError(`REFUSING: disk ${id} is not an archil.run disk`);
  return rec;
}

/** Delete a disk we own. Re-checks the live name first. Idempotent for already-gone disks. */
export async function destroyOwnedDisk(id: string): Promise<void> {
  if (id === stateDiskId()) throw new OwnershipError(`REFUSING: ${id} is archil.run's state disk`);
  const rec = await assertOwnedDiskId(id);
  if (rec.role === "state") throw new OwnershipError(`REFUSING: ${id} is a state disk`);
  let d: Disk;
  try {
    d = await archil().disks.get(id);
  } catch (e) {
    if ((e as { status?: number }).status === 404 || /not found|404/i.test((e as Error).message)) {
      await store.markDiskDeleted(id);
      return;
    }
    throw e;
  }
  if (d.name !== rec.name) throw new OwnershipError(`REFUSING: disk ${id} is named ${d.name}, our record says ${rec.name}`);
  await d.delete();
  await store.markDiskDeleted(id);
}
