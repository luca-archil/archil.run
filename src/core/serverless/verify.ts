/**
 * Run a proposed tour command once in a throwaway exec VM against the repo's disk (read-only), so visitors are only
 * shown commands that actually work here. The command runs as the unprivileged visitor user with the same egress
 * policy as visitor commands; nothing is written to any disk.
 */
import { archil, assertOwnedDiskId } from "../archil.js";
import { egressPolicy } from "../network.js";
import type { ServerlessRepo } from "../store.js";
import { verifyScript } from "./scripts.js";

export interface Verdict {
  ok: boolean;
  exitCode: number;
  ms: number;
  /** Last lines of output, for feedback to the tour writer. */
  tail: string;
}

export const VERIFY_TIMEOUT_SEC = 45;

export async function verifyCommand(repo: ServerlessRepo, command: string): Promise<Verdict> {
  if (!repo.diskId) return { ok: false, exitCode: -1, ms: 0, tail: "no repo disk" };
  assertOwnedDiskId(repo.diskId);
  try {
    const r = await archil().exec({
      disks: { repo: { disk: repo.diskId, readOnly: true } },
      command: verifyScript({ command, env: repo.manifest?.env, setup: repo.vmSetup, timeoutSec: VERIFY_TIMEOUT_SEC }),
      network: egressPolicy(),
    });
    const m = /@@VERIFY (\d+) (\d+)\s*$/.exec(r.stdout);
    const exitCode = m ? Number(m[1]) : r.exitCode ?? -1;
    const tail = r.stdout.replace(/@@VERIFY .*\s*$/, "").replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "").trim().split("\n").slice(-15).join("\n");
    return { ok: exitCode === 0, exitCode, ms: m ? Number(m[2]) : 0, tail: exitCode === 124 ? `${tail}\n(timed out after ${VERIFY_TIMEOUT_SEC}s)` : tail };
  } catch (e) {
    return { ok: false, exitCode: -1, ms: 0, tail: (e as Error).message.slice(0, 300) };
  }
}
