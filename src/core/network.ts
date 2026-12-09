/**
 * Egress policy for warm-up VMs, visitor VMs and full-machine sandboxes: package registries and git hosts only.
 * With default "deny", mining pools, spam relays, and exfiltration endpoints are all blocked.
 * Docs: compute/sandboxes/firewall (Developer plan and up).
 */
import type { SandboxNetwork } from "disk";
import { config } from "./config.js";

export const EGRESS_ALLOW = [
  // npm / yarn / pnpm (corepack downloads pnpm and yarn from the npm registry)
  "registry.npmjs.org",
  "*.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  // Python
  "pypi.org",
  "files.pythonhosted.org",
  "astral.sh",
  "*.astral.sh",
  // GitHub (clone, release tarballs used by some installers, raw files)
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  // Rust / Go (Phase 2 stacks)
  "crates.io",
  "*.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  // Debian mirrors, so visitors can apt-get a missing tool
  "deb.debian.org",
  "security.debian.org",
];

export function egressPolicy(): SandboxNetwork | undefined {
  if (config.egress === "open") return undefined;
  return { egress: { default: "deny", allow: EGRESS_ALLOW } };
}
