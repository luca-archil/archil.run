import { test } from "node:test";
import assert from "node:assert/strict";
import { AdmissionError } from "../src/core/limits";
import { RETRY_GRANT_SEC, RETRY_WINDOW_SEC, gateSession } from "../src/core/retry-grant";

/** In-memory KV (get/set/del) on a controllable clock: honours exSec and nx like the real one. */
function memKV() {
  let t = 1_000_000;
  const m = new Map<string, { v: unknown; e?: number }>();
  const live = (k: string) => {
    const x = m.get(k);
    if (x && x.e !== undefined && x.e <= t) m.delete(k);
    return m.get(k);
  };
  const db = {
    now: () => t,
    tick: (sec: number) => void (t += sec * 1000),
    keys: (prefix: string) => [...m.keys()].filter((k) => k.startsWith(prefix) && live(k)),
    failDel: false,
    failSet: false,
    get: async <T>(k: string) => ((await Promise.resolve(), live(k)?.v as T) ?? null),
    set: async (k: string, v: unknown, o: { exSec?: number; nx?: boolean } = {}) => {
      await Promise.resolve();
      if (db.failSet) throw new Error("disk unavailable");
      if (o.nx && live(k)) return false;
      m.set(k, { v, e: o.exSec ? t + o.exSec * 1000 : undefined });
      return true;
    },
    del: async (k: string) => {
      await Promise.resolve();
      if (db.failDel) throw new Error("disk unavailable");
      m.delete(k);
    },
  };
  return db;
}

type DB = ReturnType<typeof memKV>;
const busy = () => Promise.reject(new AdmissionError("archil.run is busy right now.", true));
const capped = () => Promise.reject(new AdmissionError("You've used today's sessions.", false));
const ok = () => Promise.resolve();

/** One request through the gate; counts Turnstile and admission calls. */
function req(db: DB, o: { retry?: boolean; turnstile?: boolean; admit?: () => Promise<void>; user?: string; repo?: string } = {}) {
  const calls = { verify: 0, admit: 0 };
  const run = gateSession({
    user: o.user ?? "u1",
    repo: o.repo ?? "a/b",
    retry: o.retry ?? false,
    verify: async () => (calls.verify++, o.turnstile ?? false),
    admit: () => (calls.admit++, (o.admit ?? ok)()),
    db,
    now: db.now,
  });
  return { run, calls };
}
const grants = (db: DB) => db.keys("retrygrant:").length;

test("a client retry flag alone does not skip the Turnstile check", async () => {
  const db = memKV();
  const r = req(db, { retry: true });
  assert.equal((await r.run).t, "bot_check_failed");
  assert.deepEqual(r.calls, { verify: 1, admit: 0 });
});

test("a busy answer after Turnstile issues a grant; a retry claims it without Turnstile", async () => {
  const db = memKV();
  assert.equal((await req(db, { turnstile: true, admit: busy }).run).t, "refused");
  assert.equal(grants(db), 1);
  const r = req(db, { retry: true });
  assert.equal((await r.run).t, "admitted");
  assert.deepEqual(r.calls, { verify: 0, admit: 1 });
  assert.equal(grants(db), 0);
});

test("a grant is bound to the viewer and the repo", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  assert.equal((await req(db, { retry: true, user: "u2" }).run).t, "bot_check_failed");
  assert.equal((await req(db, { retry: true, repo: "a/c" }).run).t, "bot_check_failed");
});

test("a grant is single use, even for concurrent retries", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  const rs = Array.from({ length: 5 }, () => req(db, { retry: true }));
  const out = await Promise.all(rs.map((r) => r.run));
  assert.equal(out.filter((x) => x.t === "admitted").length, 1);
  assert.equal(out.filter((x) => x.t === "bot_check_failed").length, 4);
  assert.equal(rs.reduce((n, r) => n + r.calls.admit, 0), 1, "only the claimer is charged");
});

test("a claimed grant can't be reused even if deleting it fails, and the admitted session still starts", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  db.failDel = true;
  const r = req(db, { retry: true });
  assert.equal((await r.run).t, "admitted");
  assert.equal(r.calls.admit, 1);
  assert.equal((await req(db, { retry: true }).run).t, "bot_check_failed");
});

test("grant storage errors are thrown before admission charges quota", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  db.failSet = true;
  const r = req(db, { retry: true });
  await assert.rejects(r.run, /disk unavailable/);
  assert.equal(r.calls.admit, 0);
});

test("failed verification and non-busy refusals never issue a grant", async () => {
  const db = memKV();
  const r = req(db, { turnstile: false, admit: busy });
  assert.equal((await r.run).t, "bot_check_failed");
  assert.equal(r.calls.admit, 0);
  assert.equal(grants(db), 0);
  assert.equal((await req(db, { turnstile: true, admit: capped }).run).t, "refused");
  assert.equal(grants(db), 0);
});

test("a final answer drops an outstanding grant, including for a fresh Turnstile pass", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  assert.equal((await req(db, { turnstile: true }).run).t, "admitted");
  assert.equal(grants(db), 0);
  await req(db, { turnstile: true, admit: busy }).run;
  await req(db, { retry: true, admit: capped }).run;
  assert.equal(grants(db), 0);
});

test("a grant expires RETRY_GRANT_SEC after it was issued", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  db.tick(RETRY_GRANT_SEC + 1);
  assert.equal((await req(db, { retry: true }).run).t, "bot_check_failed");
});

test("busy retries continue until RETRY_WINDOW_SEC after the Turnstile pass, then stop", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  let passed = 0;
  for (let s = 5; s < RETRY_WINDOW_SEC + 60; s += 5) {
    db.tick(5);
    const r = await req(db, { retry: true, admit: busy }).run;
    if (r.t === "bot_check_failed") break;
    passed = s;
  }
  assert.ok(passed >= RETRY_WINDOW_SEC - 5 && passed < RETRY_WINDOW_SEC, `last pass at ${passed}s`);
  assert.equal((await req(db, { retry: true }).run).t, "bot_check_failed");
});
