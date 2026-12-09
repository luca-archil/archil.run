/**
 * M0 smoke test (fork architecture, see NOTES.md):
 *   golden sandbox: clone + install a small Node repo onto its root disk → stop (checkpoint)
 *   fork twice → write a file in fork A → confirm fork B and a later fork C (= base state) don't see it.
 * Prints timings as JSON lines; paste the summary into NOTES.md.
 *
 * Usage: npm run m0 -- [owner/repo] [--keep]
 */
import "dotenv/config";
import { Archil, type Sandbox } from "disk";

const args = process.argv.slice(2);
const KEEP = args.includes("--keep");
const REPO = args.find((a) => !a.startsWith("--")) ?? "expressjs/cors";
const WORKDIR = "/workspace/repo";

if (!process.env.ARCHIL_API_KEY) throw new Error("ARCHIL_API_KEY missing (put it in .env)");
if (!process.env.ARCHIL_REGION) throw new Error("ARCHIL_REGION missing (API keys are per region)");
const archil = new Archil({ apiKey: process.env.ARCHIL_API_KEY, region: process.env.ARCHIL_REGION });

const timings: Record<string, number> = {};
async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await fn();
  } finally {
    timings[label] = Math.round(performance.now() - t0);
    console.log(JSON.stringify({ step: label, ms: timings[label] }));
  }
}

async function sh(sb: Sandbox, cmd: string, label?: string) {
  const run = () => sb.exec(cmd, { cwd: "/" });
  const r = label ? await timed(label, run) : await run();
  if (r.exitCode !== 0) {
    throw new Error(`[${sb.name}] \`${cmd}\` exited ${r.exitCode}\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout.trim();
}

const stamp = Date.now().toString(36);

/**
 * SAFETY: the Archil workspace is shared with other people's agents. We only ever stop/delete a
 * sandbox whose ID we recorded at creation in THIS process, and whose name and labels carry
 * this run's stamp. Never list sandboxes to pick deletion targets.
 */
const created: Sandbox[] = [];
const ownedIds = new Set<string>();
function own(sb: Sandbox): Sandbox {
  ownedIds.add(sb.id);
  created.push(sb);
  return sb;
}
function assertOwned(sb: Sandbox) {
  const ok =
    ownedIds.has(sb.id) &&
    sb.name.startsWith("m0-") &&
    sb.name.endsWith(`-${stamp}`) &&
    sb.labels?.app === "archil-run" &&
    sb.labels?.m0 === stamp;
  if (!ok) throw new Error(`REFUSING to touch sandbox ${sb.id} (${sb.name}): not created by this run`);
}

try {
  // 1. Golden sandbox: clone + install on its root disk.
  const golden = own(
    await timed("golden_create", () =>
      archil.sandboxes.create({
        name: `m0-golden-${stamp}`,
        baseImage: "node:24-bookworm",
        vcpuCount: 2,
        memSizeMiB: 4096,
        labels: { app: "archil-run", role: "golden", m0: stamp },
        maxTtlSeconds: 3600,
      }),
    ),
  );

  await sh(golden, `git clone --depth 1 https://github.com/${REPO}.git ${WORKDIR}`, "clone");
  await sh(
    golden,
    `cd ${WORKDIR} && (if [ -f package-lock.json ]; then npm ci --ignore-scripts; else npm install --ignore-scripts; fi) > /workspace/install.log 2>&1 || (tail -30 /workspace/install.log; exit 1)`,
    "install_cold",
  );
  const pkgCount = await sh(golden, `find ${WORKDIR}/node_modules -name package.json -not -path '*/node_modules/*/node_modules/*/node_modules/*' | wc -l`);
  const size = await sh(golden, `du -sh ${WORKDIR} | cut -f1`);
  console.log(JSON.stringify({ repo: REPO, packages: Number(pkgCount), size }));

  assertOwned(golden);
  await timed("golden_stop", () => golden.stop());
  console.log(JSON.stringify({ golden_checkpoint: golden.checkpoint }));

  // 2. Two forks = two visitors.
  const forkA = own(await timed("fork_a", () => golden.fork({ name: `m0-a-${stamp}` })));
  const forkB = own(await timed("fork_b", () => golden.fork({ name: `m0-b-${stamp}` })));

  // First command on a fresh fork ≈ time to first prompt (minus browser).
  await sh(forkA, `test -d ${WORKDIR}/node_modules && echo ok`, "fork_a_first_exec");
  await sh(forkB, `test -d ${WORKDIR}/node_modules && echo ok`, "fork_b_first_exec");

  // 3. Isolation: write in A, check B and a fresh fork C.
  await sh(forkA, `echo visitor-a > ${WORKDIR}/ONLY_IN_A.txt && sync`);
  const inB = await sh(forkB, `test -f ${WORKDIR}/ONLY_IN_A.txt && echo yes || echo no`);
  const forkC = own(await timed("fork_c", () => golden.fork({ name: `m0-c-${stamp}` })));
  const inC = await sh(forkC, `test -f ${WORKDIR}/ONLY_IN_A.txt && echo yes || echo no`);
  const inA = await sh(forkA, `test -f ${WORKDIR}/ONLY_IN_A.txt && echo yes || echo no`);

  const ok = inA === "yes" && inB === "no" && inC === "no";
  console.log(JSON.stringify({ isolation: { inA, inB, inC }, ok }));

  // 4. Tests run on a fork without reinstalling (a repo-side failure is reported, not fatal).
  const t0 = performance.now();
  const test = await forkA.exec(`cd ${WORKDIR} && npm test > /tmp/test.log 2>&1; c=$?; tail -15 /tmp/test.log; exit $c`, { cwd: "/" });
  timings.npm_test_on_fork = Math.round(performance.now() - t0);
  console.log(JSON.stringify({ npm_test_exit: test.exitCode, ms: timings.npm_test_on_fork }));
  console.log(test.stdout.trim());

  console.log(JSON.stringify({ summary: { repo: REPO, ok, timings } }, null, 2));
  if (!ok) process.exitCode = 1;
} finally {
  if (KEEP) {
    console.log("--keep: leaving sandboxes:", created.map((s) => s.name).join(", "));
  } else {
    // Delete forks first (a sandbox with forks can't be deleted).
    for (const sb of [...created].reverse()) {
      try {
        await sb.refresh();
        assertOwned(sb);
        if (sb.status === "running" || sb.status === "paused") await sb.stop();
        await sb.delete();
        console.log(JSON.stringify({ deleted: sb.name }));
      } catch (e) {
        console.error(`cleanup failed for ${sb.name}:`, (e as Error).message);
        process.exitCode = 1;
      }
    }
  }
}
