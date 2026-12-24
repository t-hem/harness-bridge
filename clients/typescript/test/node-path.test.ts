// Adapters written in Node run with the caller's Node, even when the harness environment's PATH
// finds an older or broken `node` first (seen on a host whose agent PATH starts with Node 18).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAdapters, describe, prepare } from "../src/host.js";
import { nodeScript } from "../src/control.js";

const root = path.resolve(import.meta.dirname, "..", "..", "..", "adapters");

test("node scripts are recognised by their shebang", () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "hb-node-"));
  try {
    for (const [name, head, want] of [["a", "#!/usr/bin/env node\n", true], ["b", "#!/usr/bin/env -S node --x\n", true], ["c", "#!/opt/n/bin/node\n", true], ["d", "#!/bin/sh\n", false], ["e", "#!/usr/bin/env nodejs-ish\n", false]] as const) {
      writeFileSync(path.join(d, name), head);
      assert.equal(nodeScript(path.join(d, name)), want, name);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test("control operations and planned wrappers do not use the PATH's node", async () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "hb-node-"));
  try {
    writeFileSync(path.join(d, "node"), "#!/bin/sh\necho 'wrong node' >&2\nexit 1\n");
    chmodSync(path.join(d, "node"), 0o755);
    const env = { ...process.env, PATH: d + path.delimiter + process.env.PATH };
    const sample = discoverAdapters([root]).adapters.find((a) => a.manifest.id === "sample")!;
    assert.equal((await describe(sample, { env })).id, "sample");
    const plan = await prepare(sample, { session: { id: "s", generation: 1 }, executable: "sample-harness", cwd: d, mode: "interactive", binding: { socket: path.join(d, "b.sock") }, stateDir: d }, { env });
    assert.equal(plan.env.HB_NODE, process.execPath, "wrappers are told which node to use");
  } finally { rmSync(d, { recursive: true, force: true }); }
});
