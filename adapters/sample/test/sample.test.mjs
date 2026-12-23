// Discovery, control operations, checks and a live binding, through the host API, against the
// sample adapter. Run after `npm run build`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverAdapters, probe, prepare, runCheck, cleanup } from "harness-bridge/host";
import { BindingClient, BridgeRequestError } from "harness-bridge";

const here = path.dirname(fileURLToPath(import.meta.url));
const adaptersRoot = path.resolve(here, "../..");
const harness = path.resolve(here, "../fake-harness/sample-harness");
const env = process.env;
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "hb-sample-"));

test("discovery finds the sample adapter and resolves its executable", () => {
  const d = discoverAdapters([adaptersRoot]);
  assert.deepEqual(d.problems, []);
  const a = d.forExecutable("/usr/local/bin/sample-harness");
  assert.equal(a?.manifest.id, "sample");
  assert.equal(d.byId("sample")?.entry, path.join(adaptersRoot, "sample", "adapter"));
});

test("malformed, duplicate and ambiguous adapters are reported, never picked", () => {
  const a = tmp(), b = tmp();
  try {
    cpSync(path.join(adaptersRoot, "sample"), path.join(a, "sample"), { recursive: true });
    cpSync(path.join(adaptersRoot, "sample"), path.join(b, "sample"), { recursive: true });
    // Same executable claimed by a second, valid adapter.
    cpSync(path.join(adaptersRoot, "sample"), path.join(a, "other"), { recursive: true });
    const m = JSON.parse(readFileSync(path.join(a, "other", "manifest.json"), "utf8"));
    writeFileSync(path.join(a, "other", "manifest.json"), JSON.stringify({ ...m, id: "other" }));
    // Wrong id for its directory, and an escaping entry.
    cpSync(path.join(adaptersRoot, "sample"), path.join(a, "misnamed"), { recursive: true });
    mkdirSync(path.join(a, "escape"));
    writeFileSync(path.join(a, "escape", "manifest.json"), JSON.stringify({ ...m, id: "escape", entry: "./../sample/adapter" }));
    const d = discoverAdapters([a, b]);
    assert.equal(d.byId("sample"), null, "duplicate id is excluded");
    assert.ok(d.problems.some((p) => p.message.includes('installed more than once')));
    assert.ok(d.problems.some((p) => p.message.includes('does not match directory name "misnamed"')));
    assert.ok(d.problems.some((p) => p.dir.endsWith("escape")));
    assert.equal(d.byId("other")?.manifest.id, "other");
    assert.deepEqual(discoverAdapters([a]).ambiguous, [{ executable: "sample-harness", adapterIds: ["other", "sample"] }]);
    assert.equal(discoverAdapters([a]).forExecutable("sample-harness"), null);
    assert.ok(discoverAdapters(["relative/root"]).problems.length === 1);
  } finally { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); }
});

test("probe, plan validation and required capabilities", async () => {
  const a = discoverAdapters([adaptersRoot]).byId("sample");
  const p = await probe(a, { executable: harness }, { env });
  assert.deepEqual([p.installed, p.version], [true, "1.2.0"]);
  const missing = await probe(a, { executable: "/nonexistent/sample-harness" }, { env });
  assert.equal(missing.installed, false);
  const base = { session: { id: "s1", generation: 1 }, executable: harness, cwd: "/tmp", mode: "interactive", binding: { socket: "/tmp/x.sock" }, stateDir: "/tmp" };
  const plan = await prepare(a, base, { env });
  assert.equal(plan.argv[0], path.join(a.dir, "wrapper", "bind"));
  assert.ok(!plan.capabilities.includes("resume"));
  const resume = await prepare(a, { ...base, conversationId: "conv-1" }, { env });
  assert.deepEqual(resume.argv.slice(-2), ["--resume", "conv-1"]);
  await assert.rejects(prepare(a, { ...base, required: ["mcp"] }, { env }), (e) => e instanceof BridgeRequestError && e.code === "unsupported");
  await assert.rejects(prepare(a, { ...base, mcpServers: [{ name: "x", transport: "http", url: "http://127.0.0.1:1/mcp" }] }, { env }), (e) => e.code === "unsupported");
  await assert.rejects(prepare(a, { ...base, mode: "bogus" }, { env }), (e) => e.code === "invalid_input");
  await cleanup(a, { cleanup: plan.cleanup, stateDir: "/tmp" }, { env });
});

test("the delivery check passes through the host runner", async () => {
  const a = discoverAdapters([adaptersRoot]).byId("sample");
  const w = tmp();
  try {
    const r = await runCheck(a, "delivery", { executable: harness, workdir: w, timeoutMs: 10000 }, { env });
    assert.equal(r.result, "pass", r.detail);
    assert.equal(r.version, "1.2.0");
    const missing = await runCheck(a, "delivery", { executable: "/nonexistent/sample-harness", workdir: w, timeoutMs: 5000 }, { env });
    assert.equal(missing.result, "unavailable");
  } finally { rmSync(w, { recursive: true, force: true }); }
});

test("a live session: conversation, attention, operator input, resume and session end", async () => {
  const a = discoverAdapters([adaptersRoot]).byId("sample");
  const w = tmp();
  const sock = path.join(w, "b.sock");
  const runEnv = { ...env, XDG_RUNTIME_DIR: w };
  try {
    const launch = async (extra = {}) => {
      const plan = await prepare(a, { session: { id: "s1", generation: extra.generation ?? 1 }, executable: harness, cwd: w, mode: "interactive", binding: { socket: sock }, stateDir: w, ...extra.req }, { env: runEnv });
      const child = spawn(plan.argv[0], plan.argv.slice(1), { cwd: w, env: { ...runEnv, ...plan.env }, stdio: ["pipe", "pipe", "inherit"] });
      let client;
      for (let i = 0; i < 50 && !client; i++) { try { client = await BindingClient.connect(sock, { client: "test", role: "owner" }); } catch { await new Promise((r) => setTimeout(r, 50)); } }
      const events = [];
      client.onEvent((e) => events.push(e));
      await client.subscribe();
      return { child, client, events };
    };
    const wait = async (fn) => { for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(fn()); };

    const s = await launch();
    s.child.stdin.write("hello from the operator\n");
    await wait(() => s.events.some((e) => e.type === "turn.completed"));
    const conv = s.events.find((e) => e.type === "conversation.changed").data.conversationId;
    assert.equal(s.events.find((e) => e.type === "turn.started").data.origin, "user");
    s.child.stdin.write("/ask\n");
    await wait(() => s.events.some((e) => e.type === "attention.requested"));
    assert.equal((await s.client.snapshot()).attention.length, 1);
    s.child.stdin.write("yes\n");
    await wait(() => s.events.some((e) => e.type === "attention.resolved"));
    s.child.stdin.write("/fail\n");
    await wait(() => s.events.some((e) => e.type === "turn.failed"));
    s.child.kill("SIGTERM");
    await wait(() => s.events.some((e) => e.type === "session.ended"));
    assert.equal(s.events.find((e) => e.type === "session.ended").data.hadActivity, true);

    // Exact resume of the same conversation in a new generation.
    const r = await launch({ generation: 2, req: { conversationId: conv } });
    assert.equal((await r.client.snapshot()).conversationId, conv);
    r.child.kill("SIGTERM");
    await wait(() => r.events.some((e) => e.type === "session.ended"));
  } finally { rmSync(w, { recursive: true, force: true }); }
});
