import { test } from "node:test";
import assert from "node:assert/strict";
import { isAdminIn, unauthenticatedViewer } from "../src/core/dev-viewer";
import { kv, stateDiskId } from "../src/core/kv";
import { resetStateBindingForTests, stateBinding, stateTarget } from "../src/core/state-target";

const AUTH = { AUTH_GITHUB_ID: "id", AUTH_GITHUB_SECRET: "secret", AUTH_SECRET: "s" };
const PROD_STATE = { ARCHIL_STATE_DISK_ID: "dsk-0000000000000001" };
const dev = { id: "dev", login: "dev", dev: true };

/** Every way sign-in can be incomplete: nothing set, or one of the three missing. */
const incompleteAuth = [{}, ...Object.keys(AUTH).map((k) => Object.fromEntries(Object.entries(AUTH).filter(([x]) => x !== k)))];

test("state target follows the same rule kv() uses", () => {
  assert.equal(stateTarget({ ...PROD_STATE }), "disk");
  assert.equal(stateTarget({ ...PROD_STATE, VERCEL: "1" }), "disk");
  assert.equal(stateTarget({ VERCEL: "1" }), "invalid");
  assert.equal(stateTarget({}), "file");
  assert.equal(stateTarget({ ARCHIL_STATE_DISK_ID: "" }), "file");
});

test("state disk + incomplete sign-in: no viewer and no admin, in dev and in production", () => {
  for (const auth of incompleteAuth) {
    for (const NODE_ENV of ["development", "test", "production", undefined]) {
      const env = { ...PROD_STATE, ...auth, NODE_ENV };
      for (const bound of ["disk", "file"] as const) {
        assert.equal(unauthenticatedViewer(env, bound), null, JSON.stringify({ env, bound }));
        assert.equal(isAdminIn(dev, env, bound), false, JSON.stringify({ env, bound }));
      }
    }
  }
});

test("state target undeterminable (Vercel without a state disk): no stand-in", () => {
  const env = { VERCEL: "1", NODE_ENV: "development" };
  assert.equal(unauthenticatedViewer(env, "invalid"), null);
  assert.equal(isAdminIn(dev, env, "invalid"), false);
});

test("isolated local dev (local-file state, no sign-in): the stand-in still works and is admin", () => {
  for (const auth of incompleteAuth) {
    const env = { ...auth, NODE_ENV: "development" };
    assert.deepEqual(unauthenticatedViewer(env, "file"), dev, JSON.stringify(env));
    assert.equal(isAdminIn(dev, env, "file"), true);
  }
});

test("environment says local file but the process is bound to a disk: fails closed", () => {
  const env = { NODE_ENV: "development" };
  assert.equal(unauthenticatedViewer(env, "disk"), null);
  assert.equal(isAdminIn(dev, env, "disk"), false);
});

test("production never gets the stand-in, even with local-file state", () => {
  const env = { NODE_ENV: "production" };
  assert.equal(unauthenticatedViewer(env, "file"), null);
  assert.equal(isAdminIn(dev, env, "file"), false);
});

test("full sign-in in development with local-file state: no stand-in, and a stale dev viewer isn't admin", () => {
  const env = { ...AUTH, NODE_ENV: "development" };
  assert.equal(unauthenticatedViewer(env, "file"), null);
  assert.equal(isAdminIn(dev, env, "file"), false);
});

test("with sign-in configured, admins come from ADMIN_GITHUB_LOGINS only", () => {
  const env = { ...PROD_STATE, ...AUTH, NODE_ENV: "production", ADMIN_GITHUB_LOGINS: "Alice, bob" };
  assert.equal(isAdminIn({ id: "gh:1", login: "alice" }, env, "disk"), true);
  assert.equal(isAdminIn({ id: "gh:2", login: "mallory" }, env, "disk"), false);
  assert.equal(isAdminIn(dev, env, "disk"), false, "a dev viewer is never admin once sign-in is configured");
  assert.equal(isAdminIn(null, env, "disk"), false);
});

test("a .env reload that drops the state disk can't authorize the stand-in against the cached disk KV", () => {
  const g = globalThis as unknown as { __archilRunKV?: unknown };
  const saved = { id: process.env.ARCHIL_STATE_DISK_ID, vercel: process.env.VERCEL, kv: g.__archilRunKV };
  const keys = ["AUTH_GITHUB_ID", "AUTH_GITHUB_SECRET", "AUTH_SECRET"] as const;
  const savedAuth = keys.map((k) => process.env[k]);
  try {
    for (const k of keys) delete process.env[k];
    delete process.env.VERCEL;
    delete g.__archilRunKV;
    resetStateBindingForTests();
    // Started against a state disk: kv() binds to it (the disk handle loads lazily, so nothing is contacted here).
    process.env.ARCHIL_STATE_DISK_ID = PROD_STATE.ARCHIL_STATE_DISK_ID;
    const store = kv();
    assert.equal(stateBinding().target, "disk");
    // `next dev` reloads .env without the state disk; the KV keeps the disk backend.
    delete process.env.ARCHIL_STATE_DISK_ID;
    assert.equal(kv(), store, "kv() keeps its backend");
    assert.equal(stateDiskId(), PROD_STATE.ARCHIL_STATE_DISK_ID, "the deletion guard keeps protecting the bound disk");
    const env = { ...process.env, NODE_ENV: "development" };
    assert.equal(unauthenticatedViewer(env), null, "no stand-in until a restart");
    assert.equal(isAdminIn(dev, env), false);
  } finally {
    if (saved.id === undefined) delete process.env.ARCHIL_STATE_DISK_ID;
    else process.env.ARCHIL_STATE_DISK_ID = saved.id;
    if (saved.vercel !== undefined) process.env.VERCEL = saved.vercel;
    keys.forEach((k, i) => (savedAuth[i] === undefined ? delete process.env[k] : (process.env[k] = savedAuth[i])));
    g.__archilRunKV = saved.kv;
    if (saved.kv === undefined) delete g.__archilRunKV;
    resetStateBindingForTests();
  }
});
