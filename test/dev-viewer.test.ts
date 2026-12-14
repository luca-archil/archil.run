import { test } from "node:test";
import assert from "node:assert/strict";
import { isAdminIn, unauthenticatedViewer } from "../src/core/dev-viewer";
import { stateTarget } from "../src/core/state-target";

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
      assert.equal(unauthenticatedViewer(env), null, JSON.stringify(env));
      assert.equal(isAdminIn(dev, env), false, JSON.stringify(env));
    }
  }
});

test("state target undeterminable (Vercel without a state disk): no stand-in", () => {
  const env = { VERCEL: "1", NODE_ENV: "development" };
  assert.equal(unauthenticatedViewer(env), null);
  assert.equal(isAdminIn(dev, env), false);
});

test("isolated local dev (local-file state, no sign-in): the stand-in still works and is admin", () => {
  for (const auth of incompleteAuth) {
    const env = { ...auth, NODE_ENV: "development" };
    assert.deepEqual(unauthenticatedViewer(env), dev, JSON.stringify(env));
    assert.equal(isAdminIn(dev, env), true);
  }
});

test("production never gets the stand-in, even with local-file state", () => {
  const env = { NODE_ENV: "production" };
  assert.equal(unauthenticatedViewer(env), null);
  assert.equal(isAdminIn(dev, env), false);
});

test("with sign-in configured, admins come from ADMIN_GITHUB_LOGINS only", () => {
  const env = { ...PROD_STATE, ...AUTH, NODE_ENV: "production", ADMIN_GITHUB_LOGINS: "Alice, bob" };
  assert.equal(isAdminIn({ id: "gh:1", login: "alice" }, env), true);
  assert.equal(isAdminIn({ id: "gh:2", login: "mallory" }, env), false);
  assert.equal(isAdminIn(dev, env), false, "a dev viewer is never admin once sign-in is configured");
  assert.equal(isAdminIn(null, env), false);
});
