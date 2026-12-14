/**
 * The small key-value interface archil.run keeps its state in.
 *
 * Production: objects on one Archil disk of our own (ARCHIL_STATE_DISK_ID, created once with `npm run state:create`),
 * through the disk's object API. The deletion guard refuses to delete that disk (archil.ts).
 * Local dev without ARCHIL_STATE_DISK_ID: a JSON file under DATA_DIR (.data/kv.json).
 *
 * The object API has no atomic operations (measured: parallel read-modify-writes lose updates, scripts/state-disk-probe.ts),
 * so nothing here needs one:
 *   value     one object per key: a JSON line {v, e (expiry ms), n (nonce)}
 *   set nx    a lock: append our line to the key, then read it back; we hold it only if the FIRST line is ours
 *             (a racing creator gets 409, a later appender finds someone else's line first)
 *   counter   one marker object per increment, counted by listing (concurrent increments never collide)
 *   set       one empty object per member
 *   list      one object per item, ordered by key (time + sequence)
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Disk } from "disk";
import { stateTarget } from "./state-target";

export interface KV {
  get<T>(key: string): Promise<T | null>;
  mget<T>(keys: string[]): Promise<(T | null)[]>;
  /** nx: only if absent (a lock). Returns whether it was written. */
  set(key: string, value: unknown, opts?: { exSec?: number; nx?: boolean }): Promise<boolean>;
  del(key: string): Promise<void>;
  /** Count one more (expiring after exSec); returns the new count. */
  incr(key: string, exSec?: number): Promise<number>;
  count(key: string): Promise<number>;
  sadd(key: string, member: string): Promise<void>;
  srem(key: string, member: string): Promise<void>;
  smembers(key: string): Promise<string[]>;
  /** Push to the tail of a list, then keep only the newest `cap` items (if given). */
  rpush(key: string, value: unknown, cap?: number): Promise<void>;
  /** Pop up to `count` items from the head of a list. */
  lpopAll<T>(key: string, count: number): Promise<T[]>;
  lrange<T>(key: string, start: number, stop: number): Promise<T[]>;
  /** Drop a list entirely. */
  ldel(key: string): Promise<void>;
}

// ---------- Archil disk ----------

/** Object-key-safe encoding of a KV key: [A-Za-z0-9._-] kept, everything else ~XX. */
const enc = (k: string) => k.replace(/[^A-Za-z0-9._-]/g, (c) => "~" + c.charCodeAt(0).toString(16).padStart(2, "0"));
const dec = (k: string) => k.replace(/~([0-9a-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const status = (e: unknown) => {
  const x = e as { status?: number; statusCode?: number; message?: string };
  return x.status ?? x.statusCode ?? Number(/failed: (\d{3})/.exec(x.message ?? "")?.[1] ?? 0);
};
const nonce = () => randomBytes(6).toString("hex");
let seq = 0;
/** Sortable item name: time, then a per-process sequence, then randomness. */
const itemName = () => `${Date.now().toString().padStart(15, "0")}-${(seq++ % 1e6).toString().padStart(6, "0")}-${nonce()}`;

interface Envelope {
  v: unknown;
  e?: number;
  n: string;
}

function diskKV(getDisk: () => Promise<Disk>): KV {
  const td = new TextDecoder();
  const valKey = (k: string) => `kv/${enc(k)}`;
  const setDir = (k: string) => `set/${enc(k)}/`;
  const listDir = (k: string) => `list/${enc(k)}/`;
  const ctrDir = (k: string) => `ctr/${enc(k)}/`;

  async function readEnv(path: string): Promise<Envelope | null> {
    const d = await getDisk();
    let body: Uint8Array;
    try {
      body = await d.getObject(path);
    } catch (e) {
      if (status(e) === 404) return null;
      throw e;
    }
    const first = td.decode(body).split("\n")[0];
    if (!first) return null;
    try {
      const env = JSON.parse(first) as Envelope;
      return env.e && env.e <= Date.now() ? null : env;
    } catch {
      return null;
    }
  }
  /** The first line, expired or not (for locks). */
  async function readFirst(path: string): Promise<Envelope | null> {
    try {
      const first = td.decode(await (await getDisk()).getObject(path)).split("\n")[0];
      return first ? (JSON.parse(first) as Envelope) : null;
    } catch (e) {
      if (status(e) === 404) return null;
      if (e instanceof SyntaxError) return null;
      throw e;
    }
  }
  async function delObj(path: string) {
    try {
      await (await getDisk()).deleteObject(path);
    } catch (e) {
      if (status(e) !== 404) throw e;
    }
  }
  async function list(prefix: string): Promise<string[]> {
    const r = await (await getDisk()).listObjects(prefix, { recursive: true });
    return r.objects.map((o) => o.key).sort();
  }
  const popped = new Set<string>();
  const line = (v: unknown, exSec?: number, n = nonce()) => JSON.stringify({ v, e: exSec ? Date.now() + exSec * 1000 : undefined, n }) + "\n";

  const kv: KV = {
    async get<T>(k: string) {
      return ((await readEnv(valKey(k)))?.v as T) ?? null;
    },
    mget: <T>(ks: string[]) => Promise.all(ks.map((k) => kv.get<T>(k))),
    async set(k, v, o = {}) {
      const d = await getDisk();
      const path = valKey(k);
      if (!o.nx) {
        await d.putObject(path, line(v, o.exSec), { contentType: "application/json" });
        return true;
      }
      // Lock: append our line, read back; ours only if the first line is. A stale (expired) holder is cleared and we
      // try once more; if two clear at once, the append still picks one winner.
      for (let attempt = 0; attempt < 2; attempt++) {
        const n = nonce();
        try {
          await d.appendObject(path, line(v, o.exSec, n), { contentType: "application/json" });
        } catch (e) {
          if (status(e) === 409) return false; // another writer created it first
          throw e;
        }
        const first = await readFirst(path);
        if (first?.n === n) return true;
        if (first && !(first.e && first.e <= Date.now())) return false; // held
        await delObj(path); // expired (or unreadable): clear it and retry
      }
      return false;
    },
    del: (k) => delObj(valKey(k)),
    async incr(k, exSec) {
      const exp = exSec ? Date.now() + exSec * 1000 : 9e15;
      await (await getDisk()).putObject(`${ctrDir(k)}${exp.toString().padStart(16, "0")}-${nonce()}`, "");
      return kv.count(k);
    },
    async count(k) {
      const now = Date.now();
      const keys = await list(ctrDir(k));
      const live = keys.filter((p) => Number(p.slice(ctrDir(k).length).split("-")[0]) > now);
      // Expired markers: delete in the background.
      for (const p of keys) if (!live.includes(p)) void delObj(p).catch(() => {});
      return live.length;
    },
    async sadd(k, m) {
      await (await getDisk()).putObject(setDir(k) + enc(m), "");
    },
    srem: (k, m) => delObj(setDir(k) + enc(m)),
    async smembers(k) {
      return (await list(setDir(k))).map((p) => dec(p.slice(setDir(k).length)));
    },
    async rpush(k, v, cap) {
      const d = await getDisk();
      await d.putObject(listDir(k) + itemName(), JSON.stringify(v), { contentType: "application/json" });
      if (cap) {
        const items = await list(listDir(k));
        if (items.length > cap + 50) await Promise.all(items.slice(0, items.length - cap).map(delObj));
      }
    },
    async lpopAll<T>(k: string, count: number) {
      // Items already handed out whose delete is still in flight are skipped, so nothing is delivered twice.
      const items = (await list(listDir(k))).filter((p) => !popped.has(p)).slice(0, count);
      if (!items.length) return [];
      const d = await getDisk();
      const bodies = await Promise.all(items.map((p) => d.getObject(p).then((b) => JSON.parse(td.decode(b)) as T).catch((e) => (status(e) === 404 ? null : Promise.reject(e)))));
      // Only one reader per list (the running command), so deleting after returning is safe: the caller acts sooner.
      for (const p of items) popped.add(p);
      void Promise.all(items.map((p) => delObj(p).finally(() => setTimeout(() => popped.delete(p), 5000)))).catch(() => {});
      return bodies.filter((x): x is Awaited<T> => x !== null);
    },
    async lrange<T>(k: string, a: number, b: number) {
      const items = await list(listDir(k));
      const n = items.length;
      const s = a < 0 ? Math.max(0, n + a) : a;
      const e = b < 0 ? n + b : Math.min(b, n - 1);
      const d = await getDisk();
      const picked = items.slice(s, e + 1);
      const out: T[] = [];
      for (let i = 0; i < picked.length; i += 25) {
        const vals = await Promise.all(picked.slice(i, i + 25).map((p) => d.getObject(p).then((b) => JSON.parse(td.decode(b)) as T).catch(() => null)));
        out.push(...vals.filter((x): x is Awaited<T> => x !== null));
      }
      return out;
    },
    async ldel(k) {
      await Promise.all((await list(listDir(k))).map(delObj));
    },
  };
  return kv;
}

// ---------- local file ----------

interface FileState {
  v: Record<string, { v: unknown; exp?: number }>;
}

function fileKV(dir: string): KV {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "kv.json");
  let state: FileState = { v: {} };
  let mtime = -1;
  const load = () => {
    try {
      const m = statSync(path).mtimeMs;
      if (m !== mtime) {
        state = JSON.parse(readFileSync(path, "utf8"));
        mtime = m;
      }
    } catch {
      /* no file yet */
    }
    return state;
  };
  const flush = () => {
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, path);
    mtime = statSync(path).mtimeMs;
  };
  const read = (k: string) => {
    const e = load().v[k];
    if (!e) return undefined;
    if (e.exp && e.exp <= Date.now()) {
      delete state.v[k];
      return undefined;
    }
    return e;
  };
  const clone = <T>(x: T): T => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
  const write = (k: string, v: unknown, exp?: number) => {
    state.v[k] = { v: clone(v), exp };
    flush();
  };
  const list = (k: string) => ((read(k)?.v as unknown[]) ?? []).slice();
  const set_ = (k: string) => new Set((read(k)?.v as string[]) ?? []);
  const kv: KV = {
    get: async <T>(k: string) => (clone(read(k)?.v) as T) ?? null,
    mget: async <T>(ks: string[]) => ks.map((k) => (clone(read(k)?.v) as T) ?? null),
    async set(k, v, o = {}) {
      if (o.nx && read(k)) return false;
      write(k, v, o.exSec ? Date.now() + o.exSec * 1000 : undefined);
      return true;
    },
    async del(k) {
      load();
      delete state.v[k];
      flush();
    },
    async incr(k, exSec) {
      const e = read(k);
      const n = ((e?.v as number) ?? 0) + 1;
      write(k, n, e?.exp ?? (exSec ? Date.now() + exSec * 1000 : undefined));
      return n;
    },
    count: async (k) => Number(read(k)?.v) || 0,
    async sadd(k, m) {
      const s = set_(k);
      s.add(m);
      write(k, [...s]);
    },
    async srem(k, m) {
      const s = set_(k);
      s.delete(m);
      write(k, [...s]);
    },
    smembers: async (k) => [...set_(k)],
    async rpush(k, v, cap) {
      const l = list(k);
      l.push(v);
      write(k, cap ? l.slice(-cap) : l);
    },
    async lpopAll<T>(k: string, count: number) {
      const l = list(k);
      if (!l.length) return [];
      const out = l.splice(0, count);
      write(k, l);
      return out as T[];
    },
    async lrange<T>(k: string, a: number, b: number) {
      const l = list(k);
      const n = l.length;
      const s = a < 0 ? Math.max(0, n + a) : a;
      const e = b < 0 ? n + b : Math.min(b, n - 1);
      return l.slice(s, e + 1) as T[];
    },
    ldel: (k) => kv.del(k),
  };
  return kv;
}

// ---------- selection ----------

const g = globalThis as unknown as { __archilRunKV?: KV };

/** Our state disk's ID (production). The deletion guard refuses it. */
export const stateDiskId = () => process.env.ARCHIL_STATE_DISK_ID ?? "";

/** For tests and the probe: a KV on any disk handle. */
export const kvOnDisk = (d: Disk) => diskKV(async () => d);

export function kv(): KV {
  if (!g.__archilRunKV) {
    const target = stateTarget();
    if (target === "disk") {
      const id = stateDiskId();
      let disk: Promise<Disk> | undefined;
      // Lazy import: archil.ts imports the store, which imports this file.
      const load = () =>
        import("./archil")
          .then((m) => m.archil().disks.get(id))
          .catch((e) => {
            disk = undefined; // retry on the next call
            throw e;
          });
      g.__archilRunKV = diskKV(() => (disk ??= load()));
    } else if (target === "invalid") throw new Error("Set ARCHIL_STATE_DISK_ID (state can't live on Vercel's filesystem). See DEPLOY.md.");
    else g.__archilRunKV = fileKV(process.env.DATA_DIR || ".data");
  }
  return g.__archilRunKV;
}

export const kvBackend = () => (stateDiskId() ? `archil disk ${stateDiskId()}` : "local file");
