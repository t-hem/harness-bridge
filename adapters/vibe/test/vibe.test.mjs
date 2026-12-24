// Vibe adapter: launch plans, the frame mapping against a fake runtime, and the real delivery
// check when vibe is installed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAdapters, prepare, runCheck } from "harness-bridge/host";
import { VibeSession } from "../lib/session.mjs";

const root = path.join(import.meta.dirname, "..", "..");
const adapter = () => discoverAdapters([root]).adapters.find((a) => a.manifest.id === "vibe");
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "hb-vibe-"));
// Vibe leaves read-only plugin package directories in its home.
const remove = (w) => { try { execFileSync("chmod", ["-R", "u+w", w]); } catch { /* best effort */ } rmSync(w, { recursive: true, force: true }); };
let vibe = null;
try { vibe = execFileSync("which", ["vibe"], { encoding: "utf8" }).trim() || null; } catch { /* not installed */ }

/** A fake launcher: a script whose shebang names a python with vibe-app-server beside it. */
function fakeLauncher(w) {
  const bin = path.join(w, "venv", "bin");
  mkdirSync(bin, { recursive: true });
  for (const f of ["python3", "vibe-app-server"]) { writeFileSync(path.join(bin, f), "#!/bin/sh\n"); chmodSync(path.join(bin, f), 0o755); }
  const launcher = path.join(w, "vibe");
  writeFileSync(launcher, `#!${bin}/python3\nimport sys\n`, { mode: 0o755 });
  return { launcher, python: path.join(bin, "python3") };
}
const base = (w, exe) => ({ session: { id: "s", generation: 1 }, executable: exe, cwd: w, mode: "managed", binding: { socket: path.join(w, "b.sock") }, stateDir: w });

test("plans run the launcher's python with the relay and pass MCP servers through VIBE_MCP_SERVERS", async () => {
  const w = tmp();
  try {
    const { launcher, python } = fakeLauncher(w);
    const plan = await prepare(adapter(), { ...base(w, launcher), model: "cheap",
      mcpServers: [{ name: "sb", transport: "http", url: "http://x/mcp", headers: { Authorization: { env: "TOK" }, "X-Plain": "v" } }] }, { env: process.env });
    assert.ok(plan.argv[0].endsWith("wrapper/launch"));
    assert.equal(plan.argv[1], python);
    const relay = JSON.parse(plan.argv[2]);
    assert.equal(relay.socket, path.join(w, "b.sock"));
    assert.deepEqual(plan.argv.slice(3), ["--", "--model", "cheap"]);
    assert.deepEqual(JSON.parse(plan.env.VIBE_MCP_SERVERS), [{ name: "sb", transport: "streamable-http", url: "http://x/mcp",
      auth: { type: "static", headers: { "X-Plain": "v" }, api_key_env: "TOK", api_key_header: "Authorization", api_key_format: "{token}" } }]);
    const resumed = await prepare(adapter(), { ...base(w, launcher), model: "cheap", conversationId: "7f5eb32a-8640-b3ac-e8f0-8112420f5cc8" }, { env: process.env });
    assert.deepEqual(resumed.argv.slice(3), ["--", "--resume", "7f5eb32a-8640-b3ac-e8f0-8112420f5cc8"], "no --model on resume");
    await assert.rejects(prepare(adapter(), { ...base(w, launcher), extraArgs: ["--resume"] }, { env: process.env }), (e) => e.code === "invalid_input");
    await assert.rejects(prepare(adapter(), { ...base(w, launcher), mcpServers: [{ name: "x", transport: "http", url: "http://x", headers: { A: { env: "A" }, B: { env: "B" } } }] }, { env: process.env }), (e) => e.code === "invalid_input");
    await assert.rejects(prepare(adapter(), base(w, "/bin/sh"), { env: process.env }), (e) => e.code === "unsupported");
  } finally { remove(w); }
});

function fakeRuntime() {
  const calls = [];
  const rt = new Proxy({}, { get: (_t, name) => (...args) => { calls.push([name, ...args]); } });
  return { rt, calls, last: (n) => calls.filter((c) => c[0] === n).at(-1) };
}

test("the selected session is the conversation; turns, callbacks and deliveries map onto the runtime", async () => {
  const { rt, calls, last } = fakeRuntime();
  const sent = [];
  const s = new VibeSession(rt, (f) => sent.push(f));
  assert.equal(await s.dispatch({ deliveryId: "d0", content: "x" }), "deferred", "no session yet");
  s.fromClient({ id: 3, method: "session/start", params: {} });
  s.fromServer({ id: 3, result: { state: { session: { id: "S1", title: null }, activeCallbacks: [] } } });
  assert.deepEqual(last("setConversation"), ["setConversation", "S1", "start"]);

  assert.equal(await s.dispatch({ deliveryId: "d1", content: "hello" }), "dispatched");
  assert.equal(sent[0].method, "session/turn/enqueue");
  assert.deepEqual(sent[0].params.entries[0], { entryId: "d1", role: "user", content: [{ type: "text", text: "hello" }] });
  assert.equal(s.fromServer({ id: "hb-d1", result: { queueItemId: "q" } }), false);
  s.fromServer({ method: "history/entryAdded", params: { sessionId: "S1", entry: { id: "d1", role: "user" } } });
  assert.deepEqual(last("acknowledge"), ["acknowledge", "d1"]);
  s.fromServer({ method: "turn/started", params: { sessionId: "S1", turn: { sessionId: "S1", inputEntryId: "d1" } } });
  assert.deepEqual(last("turnStarted"), ["turnStarted", "delivery", "d1"]);
  assert.equal(await s.dispatch({ deliveryId: "d2", content: "x" }), "deferred", "busy");

  s.fromServer({ method: "history/entryAdded", params: { sessionId: "S1", entry: { id: "cb1", type: "callback", detail: { kind: "approval" }, state: { status: "open" } } } });
  assert.deepEqual(last("attentionRequested"), ["attentionRequested", "cb1", "approval"]);
  s.fromServer({ method: "history/entryUpdated", params: { sessionId: "S1", entryId: "cb1", patch: [{ op: "replace", path: "/state/status", value: "answered" }] } });
  assert.deepEqual(last("attentionResolved"), ["attentionResolved", "cb1"]);

  s.fromServer({ method: "turn/completed", params: { sessionId: "S1", turn: { sessionId: "S1", status: "failed", error: { message: "quota" } } } });
  assert.equal(last("turnFailed")[1].message, "quota");
  s.fromServer({ method: "session/updated", params: { sessionId: "S1", patch: [{ op: "replace", path: "/title", value: "Fix it" }, { op: "replace", path: "/model", value: "big" }] } });
  assert.deepEqual(last("setTitle"), ["setTitle", "Fix it", "native"]);
  assert.deepEqual(last("setModel"), ["setModel", "big"]);

  s.fromClient({ id: 4, method: "session/start", params: {} });
  s.fromServer({ id: 4, result: { state: { session: { id: "S2" } } } });
  assert.deepEqual(last("setConversation"), ["setConversation", "S2", "clear"]);
  s.fromClient({ id: 5, method: "session/resume", params: {} });
  s.fromServer({ id: 5, result: { state: { session: { id: "S1" } } } });
  assert.deepEqual(last("setConversation"), ["setConversation", "S1", "resume"]);
  s.fromServer({ method: "turn/started", params: { sessionId: "S1", turn: { sessionId: "S1", inputEntryId: "rs-1" } } });
  assert.deepEqual(last("turnStarted"), ["turnStarted", "user", undefined]);
  assert.ok(calls.length > 0);
});

test("delivery check against the installed Vibe", { skip: vibe ? false : "vibe is not installed" }, async () => {
  const w = tmp();
  try {
    const r = await runCheck(adapter(), "delivery", { executable: vibe, workdir: w, timeoutMs: 40000 }, { env: process.env });
    assert.equal(r.result, "pass", `${r.detail}\n${r.diagnostics ?? ""}`);
  } finally { remove(w); }
});
