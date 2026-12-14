import { test } from "node:test";
import assert from "node:assert/strict";
import { AdmissionError } from "../src/core/limits";
import { RETRY_GRANT_SEC, RETRY_WINDOW_SEC, gateSession } from "../src/core/retry-grant";

/** In-memory KV (get/set/del) on a controllable clock: honours exSec and nx like the real one. */
function memKV() {
  let t = 1_000_000;
  const m = new Map<string, { v: unknown; e?: number }>();
  /** Expired entries read as absent but stay stored, like on the disk KV. */
  const live = (k: string) => {
    const x = m.get(k);
    return x && (x.e === undefined || x.e > t) ? x : undefined;
  };
  const db = {
    now: () => t,
    tick: (sec: number) => void (t += sec * 1000),
    keys: (prefix: string) => [...m.keys()].filter((k) => k.startsWith(prefix) && live(k)),
    /** Objects physically stored, expired or not. */
    stored: () => m.size,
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

test("a busy answer after Turnstile issues a grant; a retry claims it without Turnstile, once", async () => {
  const db = memKV();
  assert.equal((await req(db, { turnstile: true, admit: busy }).run).t, "refused");
  assert.equal(grants(db), 1);
  const r = req(db, { retry: true });
  assert.equal((await r.run).t, "admitted");
  assert.deepEqual(r.calls, { verify: 0, admit: 1 });
  assert.equal((await req(db, { retry: true }).run).t, "bot_check_failed", "the claimed grant is dead");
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

test("grant storage errors are thrown before admission charges quota", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  db.failSet = true;
  const r = req(db, { retry: true });
  await assert.rejects(r.run, /disk unavailable/);
  assert.equal(r.calls.admit, 0);
});

test("a delete error while issuing a busy grant is thrown (busy answers charge no quota)", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  db.failDel = true;
  await assert.rejects(req(db, { retry: true, admit: busy }).run, /disk unavailable/);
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

test("a final answer doesn't remove a grant another request just got on a busy answer", async () => {
  const db = memKV();
  // A (fresh pass) is admitted while B (fresh pass) is told busy in the middle of A's admission.
  let bDone!: Promise<unknown>;
  const a = req(db, { turnstile: true, admit: async () => void (await (bDone = req(db, { turnstile: true, admit: busy }).run)) });
  assert.equal((await a.run).t, "admitted");
  await bDone;
  // A2 gets in by claiming B's grant, while C (fresh pass) is told busy in the middle of A2's admission.
  let cDone!: Promise<unknown>;
  const a2 = req(db, { retry: true, admit: async () => void (await (cDone = req(db, { turnstile: true, admit: busy }).run)) });
  assert.equal((await a2.run).t, "admitted", "B's busy grant survived A's final answer");
  await cDone;
  assert.equal((await req(db, { retry: true }).run).t, "admitted", "C's busy grant survived A2's final answer");
});

test("a retry that read a grant since replaced can't use it, and doesn't block the new one", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  const old = await db.get<unknown>(db.keys("retrygrant:")[0]);
  // C claims the grant and is told busy again: a new grant replaces it and the claim is released.
  await req(db, { retry: true, admit: busy }).run;
  // R read the old grant before all that (a stale first read).
  let first = true;
  const stale = { ...db, get: async <T>(k: string) => (k.startsWith("retrygrant:") && first ? ((first = false), old as T) : db.get<T>(k)) };
  const r = await gateSession({ user: "u1", repo: "a/b", retry: true, verify: async () => false, admit: ok, db: stale, now: db.now });
  assert.equal(r.t, "bot_check_failed");
  assert.equal((await req(db, { retry: true }).run).t, "admitted", "the new grant is still claimable");
});

test("storage stays bounded: two objects per viewer and repo, however long the busy polling", async () => {
  const db = memKV();
  await req(db, { turnstile: true, admit: busy }).run;
  for (let i = 0; i < 100; i++) {
    db.tick(5);
    await req(db, { retry: true, admit: busy }).run;
  }
  await req(db, { retry: true }).run;
  assert.ok(db.stored() <= 2, `${db.stored()} objects stored`);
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
