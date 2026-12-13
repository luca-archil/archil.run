import { test } from "node:test";
import assert from "node:assert/strict";
import { RETRY_GRANT_SEC, clearRetry, grantRetry, passBotCheck } from "../src/core/retry-grant";

/** In-memory stand-in for the KV (get/set/del only). Records the expiry each key was set with. */
function memKV() {
  const m = new Map<string, unknown>();
  const ex = new Map<string, number | undefined>();
  return {
    m,
    ex,
    get: async <T>(k: string) => (m.has(k) ? (m.get(k) as T) : null),
    set: async (k: string, v: unknown, o?: { exSec?: number }) => (m.set(k, v), ex.set(k, o?.exSec), true),
    del: async (k: string) => void m.delete(k),
  };
}

/** A Turnstile verifier that fails (a spent or missing token) and counts its calls. */
function failingVerify() {
  const f = async () => (f.calls++, false);
  f.calls = 0;
  return f;
}

test("a client retry flag alone does not skip the Turnstile check", async () => {
  const db = memKV();
  const verify = failingVerify();
  assert.equal(await passBotCheck({ user: "u1", repo: "a/b", retry: true, verify }, db), false);
  assert.equal(verify.calls, 1);
});

test("a server-issued grant lets that viewer retry that repo without Turnstile", async () => {
  const db = memKV();
  await grantRetry("u1", "a/b", db);
  assert.equal([...db.ex.values()][0], RETRY_GRANT_SEC);
  const verify = failingVerify();
  assert.equal(await passBotCheck({ user: "u1", repo: "a/b", retry: true, verify }, db), true);
  assert.equal(verify.calls, 0);
});

test("a grant is bound to the viewer and the repo", async () => {
  const db = memKV();
  await grantRetry("u1", "a/b", db);
  const verify = failingVerify();
  assert.equal(await passBotCheck({ user: "u2", repo: "a/b", retry: true, verify }, db), false);
  assert.equal(await passBotCheck({ user: "u1", repo: "a/c", retry: true, verify }, db), false);
  assert.equal(verify.calls, 2);
});

test("a grant only applies to retries, and is gone once cleared", async () => {
  const db = memKV();
  await grantRetry("u1", "a/b", db);
  const verify = failingVerify();
  assert.equal(await passBotCheck({ user: "u1", repo: "a/b", retry: false, verify }, db), false);
  await clearRetry("u1", "a/b", db);
  assert.equal(await passBotCheck({ user: "u1", repo: "a/b", retry: true, verify }, db), false);
  assert.equal(verify.calls, 2);
});

test("without a retry, a Turnstile pass is required and enough", async () => {
  const db = memKV();
  assert.equal(await passBotCheck({ user: "u1", repo: "a/b", retry: false, verify: async () => true }, db), true);
});
