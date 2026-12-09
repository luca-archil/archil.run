/**
 * Read-only look at one of OUR repo disks (by repo key, from our store). Mounts it read-only in an exec VM.
 * Usage: npm run disk:peek -- owner/repo ["shell command, cwd /mnt/archil/repo"]
 */
import { archil, assertOwnedDiskId } from "../src/core/archil";
import { parseRepo } from "../src/core/github";
import { store } from "../src/core/store";

const ref = parseRepo(process.argv[2] ?? "");
const cmd = process.argv[3] ?? "tail -c 1500 .archilrun/install.log; ls -la repo | head";
const id = (await store.getRepo(ref.key))?.serverless?.diskId;
if (!id) throw new Error(`no serverless disk recorded for ${ref.key}`);
await assertOwnedDiskId(id);
const r = await archil().exec({ disks: { repo: { disk: id, readOnly: true } }, command: `cd /mnt/archil/repo && ${cmd}` });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
