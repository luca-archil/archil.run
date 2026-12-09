/**
 * Serverless probe, part 2: the per-command wrapper end to end (persisted overlay, shell state, Ctrl-C,
 * interactive programs, diff), plus security checks inside the exec VM and the egress firewall.
 *
 * SAFETY: creates two disks (ar-probe-*) through the owned-disk guard (recorded before use) and deletes
 * only those. No sandboxes. Never lists disks or sandboxes.
 */
import "dotenv/config";
import { archil, createOwnedDisk, destroyOwnedDisk, diskName } from "../src/core/archil.js";
import { MarkerParser, type PromptMarker } from "../src/core/markers.js";
import { egressPolicy } from "../src/core/network.js";
import { cloneScript, commandScript, diffScript, installScript, VISITOR_UID, WORKDIR, VM_REPO, REPO_SUBDIR } from "../src/core/serverless/scripts.js";
import { store } from "../src/core/store.js";

const results: [string, string][] = [];
const note = (k: string, v: string) => {
  results.push([k, v]);
  console.log(`  → ${k}: ${v}`);
};
const ms = (t0: number) => Math.round(performance.now() - t0);

async function main() {
  const created: string[] = [];
  try {
    let t0 = performance.now();
    const repo = await createOwnedDisk("probe", "probe", diskName("probe-repo", "cors"), VISITOR_UID);
    created.push(repo.id);
    note("create repo disk", `${ms(t0)} ms (${repo.name})`);
    t0 = performance.now();
    const me = await createOwnedDisk("probe", "probe", diskName("probe-me", "visitor"), VISITOR_UID);
    created.push(me.id);
    note("create scratch disk", `${ms(t0)} ms (${me.name})`);

    const disks = { repo: { disk: repo.id, readOnly: true }, me: me.id };

    // Warm-up as uid 1000 onto the repo disk.
    console.log("\nwarm-up");
    t0 = performance.now();
    const w = await archil().exec({
      disks: { repo: repo.id },
      command:
        cloneScript({ owner: "expressjs", repo: "cors", branch: "master" }) +
        installScript({ install: "npm install --ignore-scripts --no-audit --no-fund", setup: null, env: {}, packageCountCmd: "ls node_modules | wc -l", timeoutSec: 270 }),
    });
    note("warm-up", `exit ${w.exitCode} in ${ms(t0)} ms; ${w.stdout.split("\n").filter((l) => l.startsWith("@@STATS") || l.startsWith("@@INSTALL")).join(" | ")}${w.exitCode ? " | " + w.stderr.slice(-300) : ""}`);
    console.log("  tree:", w.stdout.split("\n").filter((l) => l.startsWith("@@TREE")).slice(0, 4).join(" | "));

    // Security checks inside a VM shaped like a visitor's (repo ro, own disk rw).
    console.log("\nsecurity checks");
    const sec = await archil().exec({
      disks,
      command: `
echo "procs: $(ps -eo user,comm --no-headers | grep -i archil | sort -u | tr '\\n' ',')"
ls -ld /opt/archil 2>&1 | head -1
echo "visitor-readable token-ish files: $(setpriv --reuid=${VISITOR_UID} --regid=${VISITOR_UID} --clear-groups find /opt/archil /run /etc /var /root -readable \\( -iname '*token*' -o -iname '*secret*' -o -iname '*cred*' \\) 2>/dev/null | head -5 | tr '\\n' ' ')"
for p in $(pgrep -f archil); do setpriv --reuid=${VISITOR_UID} --regid=${VISITOR_UID} --clear-groups test -r /proc/$p/environ && echo "visitor can read environ of pid $p" ; done; echo env-check-done
setpriv --reuid=${VISITOR_UID} --regid=${VISITOR_UID} --clear-groups touch ${VM_REPO}/${REPO_SUBDIR}/VISITOR_WROTE 2>&1 | head -1
(mount -o remount,rw ${VM_REPO} && touch ${VM_REPO}/ROOT_REMOUNT_WROTE && echo ROOT_REMOUNT_WRITE_OK) 2>&1 | tail -1
touch ${VM_REPO}/ROOT_DIRECT_WROTE 2>&1 | head -1
`,
    });
    console.log(sec.stdout.trim(), sec.stderr.trim().slice(-300));
    const leak = await repo.exec(`ls -1 /mnt/archil/ /mnt/archil/${REPO_SUBDIR} 2>&1 | grep -E 'WROTE' || echo NO_STRAY_WRITES`);
    note("writes from a visitor-shaped VM reached the shared repo disk?", leak.stdout.trim().replace(/\n/g, ", "));

    console.log("\nrename semantics on the scratch disk");
    const mvPlain = await archil().exec({ disks: { me: me.id }, command: `echo a > /mnt/archil/me/t1 && mv /mnt/archil/me/t1 /mnt/archil/me/t2 && echo MV_OK; rm -f /mnt/archil/me/t2` });
    note("rename, plain rw mount", mvPlain.stdout.includes("MV_OK") ? "works" : mvPlain.stderr.trim().slice(-120));
    const mvCond = await archil().exec({ disks: { me: { disk: me.id, conditional: true } }, command: `echo a > /mnt/archil/me/t1 && mv /mnt/archil/me/t1 /mnt/archil/me/t2 && echo MV_OK; rm -f /mnt/archil/me/t2` });
    note("rename, conditional mount", mvCond.stdout.includes("MV_OK") ? "works" : mvCond.stderr.trim().slice(-120));
    const mvQ = await archil().exec({ disks: { me: { disk: me.id, queueMs: 2000 } }, command: `echo a > /mnt/archil/me/t1 && mv /mnt/archil/me/t1 /mnt/archil/me/t2 && echo MV_OK; rm -f /mnt/archil/me/t2` });
    note("rename, exclusive mount (queueMs)", mvQ.stdout.includes("MV_OK") ? "works" : mvQ.stderr.trim().slice(-120));

    // Command runner: one streamed exec with a terminal per command.
    let n = 0;
    let cwd = WORKDIR;
    async function run(command: string, interact?: (send: (s: string) => Promise<void>, out: () => string) => Promise<void>) {
      n++;
      const t0 = performance.now();
      const proc = await archil().exec({ stream: true, disks, command: commandScript({ command, cwd, n }), terminal: { cols: 100, rows: 30 }, network: egressPolicy() });
      const startMs = ms(t0);
      const parser = new MarkerParser();
      const dec = new TextDecoder();
      let out = "";
      let firstMs: number | undefined;
      const markers: PromptMarker[] = [];
      const reader = (async () => {
        for await (const c of proc.output) {
          firstMs ??= ms(t0);
          const r = parser.push(dec.decode(c.data, { stream: true }));
          out += r.text;
          markers.push(...r.markers);
        }
      })();
      if (interact) await interact((s) => proc.sendInput(s), () => out);
      const res = await proc.wait();
      await reader;
      const m = markers.at(-1);
      if (m) cwd = m.cwd;
      console.log(`  $ ${command}\n    exit ${res.exitCode} · start ${startMs} ms · first byte ${firstMs} ms · total ${ms(t0)} ms · cwd ${m?.cwd} · changed: ${JSON.stringify(m?.status)}\n    out: ${JSON.stringify(out.slice(-240))}`);
      return { res, m, out, totalMs: ms(t0) };
    }

    console.log("\ncommands");
    const c1 = await run("echo edit >> README.md && rm LICENSE && mkdir -p newdir && echo x > newdir/f && export FOO=bar && cd test");
    note("cmd 1 (edit, delete, mkdir, export, cd)", `exit ${c1.res.exitCode}, ${c1.totalMs} ms, cwd ${c1.m?.cwd}, changed ${JSON.stringify(c1.m?.status)}`);
    const c2 = await run(`echo "cwd=$PWD FOO=\${FOO:-unset}"; tail -1 ../README.md; ls ../LICENSE 2>&1 | head -1; cat ../newdir/f`);
    const ok2 = c2.out.includes("cwd=/workspace/repo/test FOO=bar") && c2.out.includes("edit") && /No such file/.test(c2.out) && c2.out.includes("x");
    note("cmd 2 sees cmd 1's state in a new VM (cwd, env, edit, delete, new file)", ok2 ? `yes (${c2.totalMs} ms)` : "NO");
    cwd = WORKDIR;
    const c3 = await run("npm test 2>&1 | tail -4");
    note("npm test through the overlay", `exit ${c3.res.exitCode}, ${c3.totalMs} ms`);
    const c4 = await run("sleep 30", async (send) => {
      await new Promise((r) => setTimeout(r, 1500));
      await send("\x03");
    });
    note("Ctrl-C on sleep 30", `exit ${c4.res.exitCode}, marker exit ${c4.m?.exitCode}, total ${c4.totalMs} ms, state saved: ${c4.m ? "yes" : "NO"}`);
    const c5 = await run("node", async (send, out) => {
      const t = performance.now();
      while (!out().includes(">") && performance.now() - t < 8000) await new Promise((r) => setTimeout(r, 30));
      await send("6*7\r");
      const t1 = performance.now();
      while (!out().includes("42") && performance.now() - t1 < 8000) await new Promise((r) => setTimeout(r, 30));
      await send(".exit\r");
    });
    note("interactive node REPL", c5.out.includes("42") ? `works (${c5.totalMs} ms)` : `no 42 seen`);
    const c6 = await run("curl -sS -m 5 -o /dev/null -w 'npm:%{http_code} ' https://registry.npmjs.org/; curl -sS -m 5 -o /dev/null https://example.com && echo EXAMPLE_OK || echo EXAMPLE_BLOCKED");
    note("egress firewall on exec", c6.out.replace(/\s+/g, " ").trim().slice(-80));

    console.log("\ndiff + base check");
    t0 = performance.now();
    const d = await archil().exec({ disks, command: diffScript("README.md", false) });
    note("diff via exec", d.stdout.includes("+edit") ? `works (${ms(t0)} ms)` : `no diff: ${d.stderr.slice(-200)}`);
    const base = await repo.exec(`tail -1 ${REPO_SUBDIR}/README.md; test -e ${REPO_SUBDIR}/LICENSE && echo LICENSE_PRESENT; test -e ${REPO_SUBDIR}/newdir && echo NEWDIR_LEAKED || echo NO_NEWDIR`);
    note("shared repo disk untouched by visitor commands", base.stdout.includes("LICENSE_PRESENT") && base.stdout.includes("NO_NEWDIR") && !base.stdout.includes("\nedit") ? "yes" : `NO: ${base.stdout}`);
    const sz = await me.exec(`ls -la /mnt/archil; du -sh /mnt/archil/upper.tar`);
    console.log(sz.stdout);
  } finally {
    console.log("\ncleanup (only disks created by this run)");
    for (const id of created) {
      try {
        await destroyOwnedDisk(id);
        console.log(`  deleted ${store.getOwnedDisk(id)?.name}`);
      } catch (e) {
        console.error(`  FAILED to delete ${id}: ${(e as Error).message}`);
      }
    }
  }
  console.log("\n=== results");
  for (const [k, v] of results) console.log(`${k}\n    ${v}`);
}

main().catch((e) => {
  console.error("probe failed:", e);
  process.exitCode = 1;
});
