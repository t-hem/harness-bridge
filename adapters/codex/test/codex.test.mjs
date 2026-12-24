// Codex adapter: launch plans, the frame mapping against a fake runtime, and the real delivery
// check when codex is installed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverAdapters, prepare, runCheck } from "harness-bridge/host";
import { CodexSession } from "../lib/session.mjs";

const root = path.join(import.meta.dirname, "..", "..");
const adapter = () => discoverAdapters([root]).adapters.find((a) => a.manifest.id === "codex");
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "hb-codex-"));
let codex = null;
try { codex = execFileSync("which", ["codex"], { encoding: "utf8" }).trim() || null; } catch { /* not installed */ }

const base = (w) => ({ session: { id: "s", generation: 1 }, executable: "/usr/bin/codex", cwd: w, mode: "managed", binding: { socket: path.join(w, "b.sock") }, stateDir: w });

test("plans carry MCP servers as config overrides with secrets by environment name", async () => {
  const w = tmp();
  try {
    const plan = await prepare(adapter(), { ...base(w), model: "m", instructions: "be brief",
      mcpServers: [{ name: "sb", transport: "http", url: "http://x/mcp", headers: { Authorization: { env: "TOK" }, "X-Plain": "v" } },
        { name: "local", transport: "stdio", command: "srv", args: ["-v"], env: { A: "1", B: { env: "B" } } }] }, { env: process.env });
    const flags = plan.argv.slice(plan.argv.indexOf("--") + 2);
    assert.deepEqual(flags, [
      "-c", 'mcp_servers.sb={url="http://x/mcp",http_headers={X-Plain="v"},env_http_headers={Authorization="TOK"}}',
      "-c", 'mcp_servers.local={command="srv",args=["-v"],env={A="1"},env_vars=["B"]}',
      "-c", 'model="m"', "-c", 'developer_instructions="be brief"']);
    assert.ok(!JSON.stringify(plan).includes("S3CRET"));
    const resumed = await prepare(adapter(), { ...base(w), conversationId: "01a2a5cf-6d6c-77e3-bad0-f288d97695d0" }, { env: process.env, resume: true });
    assert.deepEqual(resumed.argv.slice(-2), ["resume", "01a2a5cf-6d6c-77e3-bad0-f288d97695d0"]);
    assert.ok(resumed.capabilities.includes("resume"));
    await assert.rejects(prepare(adapter(), { ...base(w), extraArgs: ["exec"] }, { env: process.env }), (e) => e.code === "invalid_input");
    await assert.rejects(prepare(adapter(), { ...base(w), mcpServers: [{ name: "x", transport: "stdio", command: "c", env: { A: { env: "B" } } }] }, { env: process.env }), (e) => e.code === "invalid_input");
  } finally { rmSync(w, { recursive: true, force: true }); }
});

function fakeRuntime() {
  const calls = [];
  const rt = new Proxy({}, { get: (_t, name) => (...args) => { calls.push([name, ...args]); } });
  return { rt, calls, names: () => calls.map((c) => c[0]) };
}

test("the selected thread is the conversation; turns, prompts and deliveries map onto the runtime", async () => {
  const { rt, calls, names } = fakeRuntime();
  const sent = [];
  const s = new CodexSession(rt, (f) => sent.push(f));
  s.connected(true);
  assert.equal(await s.dispatch({ deliveryId: "d0", content: "x", interrupt: false }), "deferred", "no thread yet");
  s.fromClient({ id: 1, method: "thread/start", params: {} });
  s.fromServer({ id: 1, result: { thread: { id: "T1", name: null }, model: "gpt" } });
  assert.deepEqual(calls.find((c) => c[0] === "setConversation"), ["setConversation", "T1", "start"]);
  assert.ok(names().includes("setReady") && names().includes("setIdle"));

  assert.equal(await s.dispatch({ deliveryId: "d1", content: "hello", interrupt: false }), "dispatched");
  assert.deepEqual(sent[0], { id: "hb-d1", method: "turn/start", params: { threadId: "T1", clientUserMessageId: "d1", input: [{ type: "text", text: "hello", text_elements: [] }] } });
  assert.equal(s.fromServer({ id: "hb-d1", result: {} }), false, "our replies stay away from the TUI");
  s.fromServer({ method: "turn/started", params: { threadId: "T1", turn: { id: "U1" } } });
  assert.deepEqual(calls.find((c) => c[0] === "turnStarted"), ["turnStarted", "delivery", "d1"]);
  s.fromServer({ method: "item/completed", params: { threadId: "T1", item: { type: "userMessage", clientId: "d1" } } });
  assert.deepEqual(calls.find((c) => c[0] === "acknowledge"), ["acknowledge", "d1"]);

  assert.equal(await s.dispatch({ deliveryId: "d2", content: "later", interrupt: false }), "deferred", "busy");
  assert.equal(await s.dispatch({ deliveryId: "d3", content: "now", interrupt: true }), "dispatched");
  assert.equal(sent[1].method, "turn/steer");
  assert.equal(sent[1].params.expectedTurnId, "U1");

  s.fromServer({ id: 9, method: "item/commandExecution/requestApproval", params: { threadId: "T1" } });
  assert.deepEqual(calls.find((c) => c[0] === "attentionRequested"), ["attentionRequested", "9", "approval"]);
  s.fromServer({ method: "turn/completed", params: { threadId: "T1", turn: { status: "failed", error: { message: "rate limited" } } } });
  assert.deepEqual(calls.filter((c) => c[0] === "attentionResolved").at(-1), ["attentionResolved", "9"]);
  assert.equal(calls.find((c) => c[0] === "turnFailed")[1].message, "rate limited");

  s.fromServer({ method: "thread/name/updated", params: { threadId: "T1", threadName: "Fix tests" } });
  assert.deepEqual(calls.filter((c) => c[0] === "setTitle").at(-1), ["setTitle", "Fix tests", "native"]);

  s.fromClient({ id: 2, method: "thread/start", params: {} });
  s.fromServer({ id: 2, result: { thread: { id: "T2" } } });
  assert.deepEqual(calls.filter((c) => c[0] === "setConversation").at(-1), ["setConversation", "T2", "clear"]);
  s.fromClient({ id: 3, method: "thread/resume", params: { threadId: "T1" } });
  s.fromServer({ id: 3, result: { thread: { id: "T1" } } });
  assert.deepEqual(calls.filter((c) => c[0] === "setConversation").at(-1), ["setConversation", "T1", "resume"]);

  s.fromClient({ id: 4, method: "turn/start", params: { threadId: "T1" } });
  s.fromServer({ method: "turn/started", params: { threadId: "T1", turn: { id: "U2" } } });
  assert.deepEqual(calls.filter((c) => c[0] === "turnStarted").at(-1), ["turnStarted", "user", undefined]);
});

test("delivery check against the installed Codex", { skip: codex ? false : "codex is not installed" }, async () => {
  const w = tmp();
  try {
    const r = await runCheck(adapter(), "delivery", { executable: codex, workdir: w, timeoutMs: 40000 }, { env: process.env });
    assert.equal(r.result, "pass", `${r.detail}\n${r.diagnostics ?? ""}`);
  } finally { rmSync(w, { recursive: true, force: true }); }
});
