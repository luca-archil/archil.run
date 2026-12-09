/** Layout on the golden sandbox's root disk (forked per visitor). SPEC §4, with $DISK = /workspace. */
export const DISK = "/workspace";
export const REPO_DIR = `${DISK}/repo`;
export const META_DIR = `${DISK}/.archilrun`;
export const MANIFEST_PATH = `${META_DIR}/manifest.json`;
export const INSTALL_LOG = `${META_DIR}/install.log`;
export const EVENTS_LOG = `${META_DIR}/events.jsonl`;
export const BASHRC = `${META_DIR}/bashrc`;

export type Stack = "node-pnpm" | "node-yarn" | "node-npm" | "python-uv" | "python-requirements" | "plain";

export interface Manifest {
  repo: string;
  url: string;
  defaultBranch: string;
  sha: string;
  stack: Stack;
  installCommand: string | null;
  /** True when lifecycle scripts were skipped (npm/pnpm/yarn --ignore-scripts). */
  scriptsIgnored: boolean;
  installOk: boolean;
  installMs: number;
  cloneMs: number;
  packageCount: number;
  sizeBytes: number;
  fileCount: number;
  /** Env vars set in every session shell so tools find the installed deps. */
  env: Record<string, string>;
  suggestedCommands: string[];
  createdAt: string;
}

/** SPEC §5 detection table, first match wins. `files` = top-level entries of the repo. */
export function detectStack(files: Set<string>): Stack {
  if (files.has("pnpm-lock.yaml")) return "node-pnpm";
  if (files.has("yarn.lock")) return "node-yarn";
  if (files.has("package-lock.json") || files.has("package.json")) return "node-npm";
  if (files.has("uv.lock") || files.has("pyproject.toml")) return "python-uv";
  if (files.has("requirements.txt") || files.has("setup.py") || files.has("setup.cfg")) return "python-requirements";
  return "plain";
}

export interface InstallPlan {
  /** Tooling to set up before install (runs as root in the golden sandbox, no secrets). */
  setup: string | null;
  install: string | null;
  scriptsIgnored: boolean;
  env: Record<string, string>;
}

const UV_SETUP =
  "command -v uv >/dev/null || (curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin INSTALLER_NO_MODIFY_PATH=1 sh)";

export function installPlan(stack: Stack, files: Set<string>): InstallPlan {
  const venvEnv = { VIRTUAL_ENV: `${REPO_DIR}/.venv`, PATH: `${REPO_DIR}/.venv/bin:${REPO_DIR}/node_modules/.bin:$PATH` };
  const nodeEnv = {
    PATH: `${REPO_DIR}/node_modules/.bin:$PATH`,
    npm_config_cache: `${DISK}/deps/npm-cache`,
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
    NPM_CONFIG_FUND: "false",
  };
  switch (stack) {
    case "node-pnpm":
      return {
        setup: "corepack enable && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm --version",
        // A lockfile the current pnpm rejects (measured: zod, "Broken lockfile") → resolve fresh rather than install nothing.
        install:
          "COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --frozen-lockfile --ignore-scripts || COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --no-frozen-lockfile --ignore-scripts || COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm install --fix-lockfile --ignore-scripts",
        scriptsIgnored: true,
        env: { ...nodeEnv, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
      };
    case "node-yarn":
      return {
        setup: "corepack enable && COREPACK_ENABLE_DOWNLOAD_PROMPT=0 yarn --version",
        // Yarn berry rejects --frozen-lockfile in favour of --immutable; v1 accepts both forms below.
        install:
          "if [ -f .yarnrc.yml ]; then YARN_ENABLE_SCRIPTS=0 yarn install --immutable || YARN_ENABLE_SCRIPTS=0 YARN_ENABLE_IMMUTABLE_INSTALLS=0 yarn install; else yarn install --frozen-lockfile --ignore-scripts || yarn install --ignore-scripts; fi",
        scriptsIgnored: true,
        env: { ...nodeEnv, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
      };
    case "node-npm":
      return {
        setup: null,
        install: files.has("package-lock.json") ? "npm ci --ignore-scripts || npm install --ignore-scripts" : "npm install --ignore-scripts",
        scriptsIgnored: true,
        env: nodeEnv,
      };
    case "python-uv":
      // Poetry projects: uv can't read poetry.lock, and their uv.lock (if any) may be a stub (measured: textual's uv
      // sync installed nothing). Run Poetry itself (via uvx) into the project venv.
      if (files.has("poetry.lock"))
        return {
          setup: UV_SETUP,
          install:
            `uv venv --seed ${REPO_DIR}/.venv && export VIRTUAL_ENV=${REPO_DIR}/.venv POETRY_VIRTUALENVS_CREATE=false && ` +
            `(uvx poetry install --no-interaction --all-groups || uvx poetry install --no-interaction --with dev || uvx poetry install --no-interaction)`,
          scriptsIgnored: false,
          env: venvEnv,
        };
      return {
        setup: UV_SETUP,
        // uv sync builds sdists, which runs package build code; it can't be disabled. Recorded via scriptsIgnored=false.
        // --all-groups: visitors want to run tests, and test deps often live in a non-default group (e.g. psf/requests).
        install: `UV_PROJECT_ENVIRONMENT=${REPO_DIR}/.venv uv sync --all-groups ${files.has("uv.lock") ? "--frozen" : ""}`.trim(),
        scriptsIgnored: false,
        env: { ...venvEnv, UV_PROJECT_ENVIRONMENT: `${REPO_DIR}/.venv` },
      };
    case "python-requirements":
      return {
        setup: UV_SETUP,
        // requirements files and/or a setup.py/setup.cfg package (installed editable, with test extras when it has them).
        install: [
          `uv venv --seed ${REPO_DIR}/.venv`, // --seed: include pip, which visitors expect
          ...["requirements.txt", "requirements-dev.txt", "requirements_dev.txt", "requirements-test.txt"]
            .filter((f) => files.has(f))
            .map((f) => `VIRTUAL_ENV=${REPO_DIR}/.venv uv pip install -r ${f}`),
          ...(files.has("setup.py") || files.has("setup.cfg")
            ? [`(VIRTUAL_ENV=${REPO_DIR}/.venv uv pip install -e '.[test]' || VIRTUAL_ENV=${REPO_DIR}/.venv uv pip install -e '.[dev]' || VIRTUAL_ENV=${REPO_DIR}/.venv uv pip install -e .)`]
            : []),
        ].join(" && "),
        scriptsIgnored: false,
        env: venvEnv,
      };
    case "plain":
      return { setup: null, install: null, scriptsIgnored: true, env: {} };
  }
}

/**
 * Shell rc for session shells. PROMPT_COMMAND emits an OSC 777 marker before every prompt:
 *   ESC ] 777 ; archilrun ; <exit> ; <history#> ; <base64 cwd> ; <base64 last command> BEL
 * The orchestrator strips these, so the browser never sees them (SPEC §3 rule 4). The command text is
 * used in memory to tick off tour steps and is never stored.
 */
export function bashrc(env: Record<string, string>): string {
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}="${v.replace(/"/g, '\\"')}"`)
    .join("\n");
  return `# archil.run session shell
[ -f /etc/bash.bashrc ] && . /etc/bash.bashrc
export TERM=xterm-256color
export HISTCONTROL=
export HISTFILE=/dev/null
${exports}
PS1='\\[\\e[38;5;245m\\]archil.run\\[\\e[0m\\] \\[\\e[1;36m\\]\\W\\[\\e[0m\\] \\$ '
alias ls='ls --color=auto'
__archilrun_prompt() {
  local ec=$?
  local h n c
  h=$(history 1)
  n=$(printf '%s' "$h" | awk '{print $1}')
  c=$(printf '%s' "$h" | sed 's/^ *[0-9]* *//')
  printf '\\033]777;archilrun;%s;%s;%s;%s\\007' "$ec" "\${n:-0}" "$(printf '%s' "$PWD" | base64 -w0)" "$(printf '%s' "$c" | head -c 2000 | base64 -w0)"
  return $ec
}
PROMPT_COMMAND=__archilrun_prompt
cd ${REPO_DIR} 2>/dev/null || true
`;
}

/** Suggested commands from package.json scripts / python layout. Runs on the orchestrator from file contents. */
export function suggestCommands(stack: Stack, pkgJson: string | null, files: Set<string>): string[] {
  const out: string[] = [];
  if (stack.startsWith("node") && pkgJson) {
    const runner = stack === "node-pnpm" ? "pnpm" : stack === "node-yarn" ? "yarn" : "npm";
    try {
      const scripts = Object.keys(JSON.parse(pkgJson).scripts ?? {});
      for (const s of ["test", "build", "lint", "dev", "start"]) {
        if (scripts.includes(s)) out.push(s === "test" || s === "start" ? `${runner} ${s}` : `${runner} run ${s}`);
      }
    } catch {
      /* malformed package.json: no suggestions */
    }
  }
  if (stack.startsWith("python")) {
    if (files.has("tests") || files.has("test") || files.has("pytest.ini") || files.has("conftest.py")) out.push("python -m pytest -q");
    out.push("python");
  }
  out.push("ls -la", "git log --oneline -5");
  return out;
}

/** Prints the number of installed packages (run in the repo dir after install). */
export function packageCountCmd(stack: string): string {
  if (stack === "node-pnpm") return "ls node_modules/.pnpm 2>/dev/null | grep -vc '^lock\\|^node_modules$' || echo 0";
  if (stack.startsWith("node")) {
    // Every directory under any node_modules that holds a package.json at a package root.
    return `node -e 'const fs=require("fs"),p=require("path");let n=0;function w(d){let es;try{es=fs.readdirSync(d,{withFileTypes:true})}catch{return}for(const e of es){if(!e.isDirectory()||e.name.startsWith("."))continue;const f=p.join(d,e.name);if(e.name.startsWith("@")){w(f);continue}if(fs.existsSync(p.join(f,"package.json")))n++;w(p.join(f,"node_modules"))}}w("node_modules");console.log(n)'`;
  }
  if (stack.startsWith("python")) return "ls -d .venv/lib/python*/site-packages/*.dist-info 2>/dev/null | wc -l";
  return "echo 0";
}
