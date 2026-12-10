import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArchilConfig, toArchilConfig } from "../lib/archil-config";

test("parses a full config", () => {
  const { config, problems } = parseArchilConfig(
    JSON.stringify({
      setup: "make deps && make",
      apt: ["libncurses-dev"],
      env: { RUST_LOG: "info", DEBUG: 1 },
      commands: ["make test"],
      tour: { summary: "A snake game.", steps: [{ title: "Build", command: "make" }, { title: "Play", command: "./bin/nsnake", interactive: true }] },
    }),
  );
  assert.deepEqual(problems, []);
  assert.equal(config?.setup, "make deps && make");
  assert.deepEqual(config?.env, { RUST_LOG: "info", DEBUG: "1" });
  assert.equal(config?.tour?.steps.length, 2);
  assert.equal(config?.tour?.steps[1].interactive, true);
});

test("drops unsafe or malformed parts and reports them", () => {
  const { config, problems } = parseArchilConfig(
    JSON.stringify({
      apt: ["libssl-dev", "bad name; rm -rf /"],
      env: { PATH: "/evil", LD_PRELOAD: "x.so", OK: "1", "BAD-NAME": "x", MULTI: "a\nb" },
      commands: ["make test", "line1\nline2"],
      tour: { steps: [{ title: "No command" }, { title: "Test", command: "make test" }] },
    }),
  );
  assert.deepEqual(config?.apt, ["libssl-dev"]);
  assert.deepEqual(config?.env, { OK: "1" });
  assert.deepEqual(config?.commands, ["make test"]);
  assert.equal(config?.tour?.steps.length, 1);
  assert.ok(problems.length >= 4);
});

test("rejects invalid JSON without throwing", () => {
  const { config, problems } = parseArchilConfig("{ not json");
  assert.equal(config, null);
  assert.match(problems[0], /isn't valid JSON/);
});

test("exports a working setup that parses back", () => {
  const out = toArchilConfig(
    { installCommand: "cargo build", env: { RUSTFLAGS: "-A warnings", HOME: "/x" }, suggestedCommands: ["cargo test"] },
    { summary: "s", steps: [{ title: "Intro", kind: "archil", command: "echo hi" }, { title: "Test", kind: "repo", command: "cargo test" }] },
  );
  const { config, problems } = parseArchilConfig(out);
  assert.deepEqual(problems, []);
  assert.equal(config?.setup, "cargo build");
  assert.deepEqual(config?.env, { RUSTFLAGS: "-A warnings" });
  assert.deepEqual(config?.tour?.steps.map((s) => s.title), ["Test"]);
});
