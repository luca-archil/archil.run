import { test } from "node:test";
import assert from "node:assert/strict";
import { MarkerParser } from "../src/core/markers.js";

const b = (s: string) => Buffer.from(s).toString("base64");
const mk = (ec: number, n: number, cwd: string, cmd = "") => `\x1b]777;archilrun;${ec};${n};${b(cwd)};${b(cmd)}\x07`;

test("strips a whole marker", () => {
  const p = new MarkerParser();
  const r = p.push(`hello${mk(0, 3, "/workspace/repo", "npm test -- --grep \"a;b\"")}$ `);
  assert.equal(r.text, "hello$ ");
  assert.deepEqual(r.markers, [{ exitCode: 0, historyNumber: 3, cwd: "/workspace/repo", command: 'npm test -- --grep "a;b"' }]);
});

test("handles a marker split at every position", () => {
  const full = `a${mk(1, 7, "/x")}b`;
  for (let i = 1; i < full.length; i++) {
    const p = new MarkerParser();
    const r1 = p.push(full.slice(0, i));
    const r2 = p.push(full.slice(i));
    assert.equal(r1.text + r2.text, "ab", `split at ${i}`);
    assert.deepEqual([...r1.markers, ...r2.markers], [{ exitCode: 1, historyNumber: 7, cwd: "/x", command: "" }]);
  }
});

test("passes through other escape sequences", () => {
  const p = new MarkerParser();
  const s = "\x1b]0;title\x07\x1b[1;32mgreen\x1b[0m";
  assert.equal(p.push(s).text, s);
});

test("old 3-field markers still parse (prompt hooks from before the command field was added)", () => {
  const p = new MarkerParser();
  const r = p.push(`\x1b]777;archilrun;0;1;${b("/r")}\x07`);
  assert.deepEqual(r.markers, [{ exitCode: 0, historyNumber: 1, cwd: "/r", command: "" }]);
});

test("5-field serverless marker carries git status", () => {
  const p = new MarkerParser();
  const b = (s: string) => Buffer.from(s).toString("base64");
  const { markers } = p.push(`out\x1b]777;archilrun;1;3;${b("/workspace/repo/test")};${b("npm test")};${b(" M README.md\n?? new.txt\n")}\x07`);
  assert.equal(markers[0].status, " M README.md\n?? new.txt\n");
  assert.equal(markers[0].cwd, "/workspace/repo/test");
  assert.equal(markers[0].exitCode, 1);
});
