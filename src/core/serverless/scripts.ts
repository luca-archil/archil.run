/**
 * Shell scripts run inside serverless exec VMs (`disk.exec` / `archil.exec`: a fresh microVM per call).
 *
 * Layout inside every VM:
 *   /mnt/archil/repo   the repo's Archil disk, mounted READ-ONLY (shared by every visitor)
 *   /mnt/archil/me     the visitor's own scratch disk, read-write (one per session, never shared)
 *   /workspace/repo    overlayfs: lower = repo disk, upper = tmpfs. The visitor works here.
 *
 * Overlay upper dirs can't live on Archil's FUSE mount (measured: mount fails), so the upper lives on
 * tmpfs during the command and is tarred to the scratch disk afterwards; the next command restores it.
 * Shell state (cwd, exported env) is saved the same way: the visitor's whole session is files on their disk.
 *
 * The wrapper runs as root (needed for mount); the visitor's command runs as uid 1000 via setpriv.
 * CI=true: a VM has no "later", so test runners must run once instead of entering watch mode (measured: cross-env's
 * `npm test` started vitest's watcher and sat until the 280 s timeout).
 * FORCE_COLOR=1: CI makes chalk/supports-color drop colors; this keeps the terminal colorful.
 */

export const VM_REPO = "/mnt/archil/repo";
export const VM_ME = "/mnt/archil/me";
export const WORKDIR = "/workspace/repo";
export const VISITOR_UID = 1000;
/** Where the repo tree lives on the repo disk. */
export const REPO_SUBDIR = "repo";
export const META_SUBDIR = ".archilrun";
export const SERVERLESS_TIMEOUT_SEC = 280; // exec hard limit is 300 s; leave time to save state

const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
/** Single-quote for bash. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export const asVisitor = (cmd: string) =>
  `setpriv --reuid=${VISITOR_UID} --regid=${VISITOR_UID} --clear-groups env -i HOME=/tmp/h USER=visitor LANG=C.UTF-8 TERM=xterm-256color ` +
  `PATH=${PATH} PAGER=cat GIT_PAGER=cat CI=true FORCE_COLOR=1 NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false ` +
  `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*' bash -c ${q(cmd)}`;

/** Restore the visitor's layer and mount the overlay at WORKDIR. */
const mountOverlay = `
U=/tmp/ar/u; W=/tmp/ar/w
mkdir -p "$U" "$W" ${WORKDIR} /tmp/h && chown ${VISITOR_UID}:${VISITOR_UID} /tmp/h
command -v python >/dev/null || ln -sf "$(command -v python3)" /usr/local/bin/python   # image ships only python3
# Your home dir (~/.bashrc, ~/.gitconfig, saved aliases) rides along on your disk too.
if [ -s ${VM_ME}/home.tar ]; then tar -C /tmp/h --numeric-owner -xpf ${VM_ME}/home.tar 2>/dev/null; fi
if [ -s ${VM_ME}/upper.tar ]; then tar -C "$U" --xattrs --xattrs-include='trusted.*' --numeric-owner -xpf ${VM_ME}/upper.tar || echo "archil.run: could not restore your earlier changes" >&2; fi
chown ${VISITOR_UID}:${VISITOR_UID} "$U"   # the overlay root takes the upper dir's owner
mount -t overlay overlay -o lowerdir=${VM_REPO}/${REPO_SUBDIR},upperdir="$U",workdir="$W" ${WORKDIR} || { echo "archil.run: overlay mount failed" >&2; exit 97; }
`;

/**
 * The visitor's changes in `git status --porcelain` form, read from the overlay's upper layer (the only place
 * their changes can be) instead of running git status, which lstat()s every tracked file over the network mount
 * (measured: ~1 s per command on rich's 553 files, cold in each fresh VM). Whiteouts are deletions; a path that
 * exists on the repo disk is a modification, otherwise it's new. Ignored files (e.g. a pip install into .venv) are
 * filtered with one `git check-ignore`, which, like git status, never hides tracked files.
 */
export const changesFromUpper =
  `cd /tmp/ar/u && find . -mindepth 1 -path ./.git -prune -o \\( -type f -o -type l -o -type c \\) -printf '%y\\t%P\\n' 2>/dev/null | head -2000 > /tmp/h/.ar-chg; ` +
  `cd ${WORKDIR} && cut -f2- /tmp/h/.ar-chg | git check-ignore --stdin > /tmp/h/.ar-ign 2>/dev/null; ` +
  `awk -F'\\t' 'FILENAME==ARGV[1]{ign[$0]=1;next} !($2 in ign)' /tmp/h/.ar-ign /tmp/h/.ar-chg | head -100 | ` +
  `while IFS=$(printf '\\t') read -r t p; do if [ "$t" = c ]; then echo " D $p"; elif [ -e ${VM_REPO}/${REPO_SUBDIR}/"$p" ] || [ -L ${VM_REPO}/${REPO_SUBDIR}/"$p" ]; then echo " M $p"; else echo "?? $p"; fi; done; ` +
  `rm -f /tmp/h/.ar-chg /tmp/h/.ar-ign`;

/**
 * One visitor command. Emits the same OSC 777 prompt marker as the sandbox bashrc, with a 5th field:
 * base64 `git status --porcelain` (so the orchestrator learns changed files without another VM).
 */
export function commandScript(opts: { command: string; cwd: string; n: number; env?: Record<string, string>; setup?: string | null }): string {
  const user = `
${exportsFor(opts.env ?? {})}
[ -f ${VM_ME}/env.sh ] && . ${VM_ME}/env.sh 2>/dev/null
shopt -s expand_aliases
[ -f ~/.bashrc ] && . ~/.bashrc 2>/dev/null
[ -f ~/.archilrun_shell ] && . ~/.archilrun_shell 2>/dev/null
cd "$1" 2>/dev/null || cd ${WORKDIR}
trap - INT
eval "$(printf %s "$2" | base64 -d)"
ec=$?
pwd > /tmp/h/.cwd
export -p | grep -vE '^declare -x (PWD|OLDPWD|SHLVL|_|HOME|USER|TERM|PATH|LANG)=' > /tmp/h/.env
# Aliases and functions typed at the prompt survive to the next VM, like a normal shell session.
{ alias -p; declare -f; } > ~/.archilrun_shell 2>/dev/null
exit $ec`;
  return `set -u
${mountOverlay}
${opts.setup ? `(${opts.setup}) >/dev/null 2>&1` : ""}
trap 'true' INT
timeout --foreground -k 5 ${SERVERLESS_TIMEOUT_SEC} ${asVisitor(user)} _ ${q(opts.cwd)} ${q(b64(opts.command))}
ec=$?
cwd=$(cat /tmp/h/.cwd 2>/dev/null || echo ${WORKDIR})
# Early 4-field marker: the command is done; the orchestrator stops sending keystrokes to this VM while it saves.
printf '\\033]777;archilrun;%s;%s;%s;\\007' "$ec" "${opts.n}" "$(printf %s "$cwd" | base64 -w0)"
[ $ec -eq 124 ] && echo "archil.run: stopped after ${SERVERLESS_TIMEOUT_SEC}s (serverless commands are limited to ~5 min)" >&2
[ -f /tmp/h/.env ] && cp /tmp/h/.env ${VM_ME}/env.sh
tar -C /tmp/h --numeric-owner --exclude=./.npm --exclude=./.uv-cache --exclude=./.cache --exclude=./.cwd --exclude=./.env -cpf ${VM_ME}/home.tar . 2>/dev/null
st=$(${asVisitor(changesFromUpper)} | base64 -w0)
cd / && umount ${WORKDIR} 2>/dev/null
# Overwrite in place: renames on a shared-mode Archil mount need a delegation checkout (measured: EROFS).
tar -C "$U" --xattrs --xattrs-include='trusted.*' --numeric-owner -cpf ${VM_ME}/upper.tar .
printf '\\033]777;archilrun;%s;%s;%s;%s;%s\\007' "$ec" "${opts.n}" "$(printf %s "$cwd" | base64 -w0)" ${q(b64(opts.command))} "$st"
exit $ec
`;
}

/**
 * Try a proposed tour command once, the way a visitor would run it, in a throwaway VM: repo disk read-only, overlay
 * on tmpfs, no visitor disk (nothing is saved). Prints the command's output, then `@@VERIFY <exit> <ms>`.
 */
export function verifyScript(opts: { command: string; env?: Record<string, string>; setup?: string | null; timeoutSec: number }): string {
  const user = `${exportsFor(opts.env ?? {})} cd ${WORKDIR}; eval "$(printf %s "$1" | base64 -d)"`;
  return `set -u
${mountOverlay}
${opts.setup ? `(${opts.setup}) >/dev/null 2>&1` : ""}
t0=$(date +%s%3N)
timeout -k 3 ${opts.timeoutSec} ${asVisitor(user)} _ ${q(b64(opts.command))} < /dev/null > /tmp/ar/verify.out 2>&1
ec=$?   # exec scripts run under /bin/sh (dash): no PIPESTATUS, so no pipe here
tail -c 4000 /tmp/ar/verify.out
echo "@@VERIFY $ec $(( $(date +%s%3N) - t0 ))"
`;
}

/** Read-only inspection of the visitor's merged view (diff of one path). */
export function diffScript(path: string, untracked: boolean): string {
  const p = q(path);
  const body = untracked
    ? `cd ${WORKDIR} && if [ -d ${p} ]; then find ${p} -maxdepth 2 | head -50; else head -c 40000 -- ${p}; fi`
    : `cd ${WORKDIR} && git --no-pager diff --no-color --no-ext-diff HEAD -- ${p} | head -c 40000`;
  return `set -u
${mountOverlay}
${asVisitor(body)}`;
}

// ---------- warm-up (repo disk mounted read-write at /mnt/archil/repo) ----------
// The repo is bind-mounted at WORKDIR during warm-up too, so absolute paths baked in by installers
// (Python venv shebangs, pyvenv.cfg) are the same paths visitors see through the overlay.

const bindRepo = `
mkdir -p /tmp/h && chown ${VISITOR_UID}:${VISITOR_UID} /tmp/h
${asVisitor(`mkdir -p ${VM_REPO}/${REPO_SUBDIR} ${VM_REPO}/${META_SUBDIR}`)} || exit 11
mkdir -p ${WORKDIR} && mount --bind ${VM_REPO}/${REPO_SUBDIR} ${WORKDIR} || exit 12
`;

/** Clone onto the repo disk. Prints `@@FILE <name>` for each top-level entry and `@@CLONE_MS <n>`. */
export function cloneScript(opts: { owner: string; repo: string; branch: string }): string {
  return `set -u
${bindRepo}
${asVisitor(
  `set -e; t0=$(date +%s%3N); git clone -q --depth 1 --branch ${q(opts.branch)} https://github.com/${opts.owner}/${opts.repo}.git ${WORKDIR}; ` +
    `echo "@@CLONE_MS $(( $(date +%s%3N) - t0 ))"; ls -A ${WORKDIR} | sed 's/^/@@FILE /'`,
)}
`;
}

/**
 * Install deps onto the repo disk (as uid 1000, no credentials). Writes .archilrun/install.log.
 * Prints `@@INSTALL <exit> <ms>`, `@@STATS {json}` and `@@TREE type\tbytes\tfiles\tname` lines.
 */
export function installScript(opts: { setup: string | null; install: string | null; env: Record<string, string>; packageCountCmd: string; timeoutSec: number }): string {
  const M = `${VM_REPO}/${META_SUBDIR}`;
  const env = exportsFor(opts.env);
  const install = opts.install
    ? `${env} cd ${WORKDIR} && t0=$(date +%s%3N); timeout ${opts.timeoutSec} sh -c ${q(opts.install)} > ${M}/install.log 2>&1; ec=$?; echo "@@INSTALL $ec $(( $(date +%s%3N) - t0 ))"`
    : `echo "(no dependency manifest found)" > ${M}/install.log; echo "@@INSTALL 0 0"`;
  return `set -u
${bindRepo}
${opts.setup ?? "true"}
${asVisitor(install)}
${asVisitor(
  `${env} cd ${WORKDIR} && printf '@@STATS {"sizeBytes":%s,"fileCount":%s,"packageCount":%s}\n' ` +
    `"$(du -sb . | cut -f1)" "$(find . -type f | wc -l)" "$( (${opts.packageCountCmd}) 2>/dev/null | tail -1 || echo 0)"; ` +
    `for e in * .[!.]*; do [ "$e" = .git ] && continue; [ -e "$e" ] || continue; if [ -d "$e" ]; then t=d; n=$(find "$e" -type f | wc -l); else t=f; n=1; fi; ` +
    `printf '@@TREE %s\t%s\t%s\t%s\n' "$t" "$(du -sb "$e" | cut -f1)" "$n" "$e"; done | head -80; ` +
    // What the warm-up itself changed (e.g. a generated uv.lock): hidden from visitors' change lists.
    `git --no-optional-locks status --porcelain=v1 2>/dev/null | head -200 | sed 's/^/@@BASE /'`,
)}
`;
}

/** Sandbox-mode paths that don't exist (or aren't writable) in an exec VM. VMs are throwaway, so caches go to /tmp. */
// uv-managed Pythons (downloaded when a repo pins e.g. .python-version 3.15) must live on the repo disk: the venv
// symlinks to them, and /tmp vanishes with the warm-up VM (measured: rich's venv pointed at a deleted /tmp Python).
export const VM_ENV_OVERRIDES: Record<string, string> = {
  npm_config_cache: "/tmp/h/.npm",
  UV_CACHE_DIR: "/tmp/h/.uv-cache",
  UV_PYTHON_INSTALL_DIR: `${VM_REPO}/${META_SUBDIR}/python`,
};

/** `export K="V";` for the manifest env (values may reference $PATH). */
export function exportsFor(env: Record<string, string>): string {
  return Object.entries({ ...env, ...VM_ENV_OVERRIDES })
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `export ${k}="${v.replace(/["\\`]/g, "\\$&")}";`)
    .join(" ");
}

// ---------- full machine: one long-running sandbox per visitor, same disk ----------
// The sandbox mounts the repo disk read-only at VM_REPO (sandbox `mounts`), and the overlay is mounted once at boot
// with the same paths as in exec VMs, so changesFromUpper works unchanged. No scratch disk: the upper layer lives on
// the sandbox's tmpfs for the session and is deleted with the sandbox.

export const MACHINE_BASHRC = "/tmp/ar/bashrc";
export const MACHINE_NPROC = 512;

/** Root setup at boot: overlay, python alias, the repo's per-VM setup, and the session shell's rc file. */
export function machineSetupScript(opts: { bashrc: string; setup?: string | null }): string {
  if (opts.bashrc.split("\n").includes("ARRC")) throw new Error("bashrc contains the heredoc delimiter");
  return `set -eu
U=/tmp/ar/u; W=/tmp/ar/w
mkdir -p "$U" "$W" ${WORKDIR} /tmp/h && chown ${VISITOR_UID}:${VISITOR_UID} /tmp/h "$U"
command -v python >/dev/null || ln -sf "$(command -v python3)" /usr/local/bin/python
mount -t overlay overlay -o lowerdir=${VM_REPO}/${REPO_SUBDIR},upperdir="$U",workdir="$W" ${WORKDIR}
${opts.setup ? `(${opts.setup}) >/dev/null 2>&1 || true` : ""}
cat > ${MACHINE_BASHRC} <<'ARRC'
${opts.bashrc}
ARRC
chmod 644 ${MACHINE_BASHRC}
echo setup-ok`;
}

/** The visitor's interactive shell: uid 1000, a hard process limit (fork-bomb guard; root ignores nproc). */
export function machineShellCommand(): string {
  return (
    `bash -c 'ulimit -Su ${MACHINE_NPROC}; ulimit -Hu ${MACHINE_NPROC}; ` +
    `exec setpriv --reuid=${VISITOR_UID} --regid=${VISITOR_UID} --clear-groups env -i HOME=/tmp/h USER=visitor LANG=C.UTF-8 TERM=xterm-256color ` +
    `PATH=${PATH} PAGER=cat GIT_PAGER=cat bash --rcfile ${MACHINE_BASHRC} -i'`
  );
}
