/**
 * Egress policy for warm-up VMs and visitor VMs: package registries and git hosts only.
 * With default "deny", mining pools, spam relays, and exfiltration endpoints are all blocked.
 * Docs: compute/sandboxes/firewall (Developer plan and up).
 */
import type { SandboxNetwork } from "disk";
import { config } from "./config";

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
  // Toolchains and package registries a Claude-written setup may fetch (setup-agent.ts): official hosts only
  "static.rust-lang.org",
  "sh.rustup.rs",
  "go.dev",
  "dl.google.com",
  "rubygems.org",
  "*.rubygems.org",
  "cache.ruby-lang.org",
  "repo.maven.apache.org",
  "repo1.maven.org",
  "dlcdn.apache.org",
  "archive.apache.org",
  "services.gradle.org",
  "downloads.gradle.org",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  "ziglang.org",
  "nodejs.org",
  "packagist.org",
  "repo.packagist.org",
  "getcomposer.org",
  "hex.pm",
  "repo.hex.pm",
  // Ubuntu (the VM image is Ubuntu 22.04) and Debian mirrors, so a missing library can be fetched
  "archive.ubuntu.com",
  "*.archive.ubuntu.com",
  "security.ubuntu.com",
  "ports.ubuntu.com",
  "deb.debian.org",
  "security.debian.org",
];

export function egressPolicy(): SandboxNetwork | undefined {
  if (config.egress === "open") return undefined;
  return { egress: { default: "deny", allow: EGRESS_ALLOW } };
}
