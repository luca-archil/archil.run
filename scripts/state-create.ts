/**
 * Create archil.run's state disk (once per deployment): an Archil disk of our own where the app keeps its records
 * (which disks it created, repos, sessions). Prints the ID to set as ARCHIL_STATE_DISK_ID. Code never deletes it.
 * Usage: npm run state:create
 */
import { archil, NAME_PREFIX } from "../src/core/archil";

if (process.env.ARCHIL_STATE_DISK_ID) {
  console.error(`ARCHIL_STATE_DISK_ID is already set (${process.env.ARCHIL_STATE_DISK_ID}); not creating another.`);
  process.exit(1);
}
const name = `${NAME_PREFIX}state-${Math.random().toString(36).slice(2, 8)}`;
const { disk } = await archil().disks.create({ name } as never);
if (disk.name !== name) throw new Error(`unexpected name ${disk.name}`);
// Record it in its own store, so the ownership records are complete (the guard refuses role "state" anyway).
process.env.ARCHIL_STATE_DISK_ID = disk.id;
const { store } = await import("../src/core/store");
await store.addOwnedDisk({ id: disk.id, name: disk.name, role: "state", repo: "-", createdAt: new Date().toISOString() });
console.log(`created ${disk.name}\n\nARCHIL_STATE_DISK_ID=${disk.id}`);
