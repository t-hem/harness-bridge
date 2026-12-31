// Pi adapter: extension-event translation against a real BindingRuntime with a fake `pi` (no Pi
// needed), launch plans, and the real delivery check when pi is installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BindingRuntime } from "harness-bridge/binding";
import { discoverAdapters, prepare, runCheck } from "harness-bridge/host";
import { BindingClient } from "harness-bridge";
import { PiSession, MESSAGE_TYPE } from "../extension/session.mjs";
import { PastedImages } from "../extension/images.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const adapter = () => discoverAdapters([path.resolve(here, "../..")]).byId("pi");
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "hb-pi-"));

/** Just enough of Pi's extension API: handlers, sendMessage, and a mutable ctx. */
function fakePi() {
  const handlers = new Map();
  const sent = [];
  const state = { idle: true, editor: "", pendingMsgs: false, id: "conv-1", entries: [], name: undefined };
  const ctx = {
    isIdle: () => state.idle, hasPendingMessages: () => state.pendingMsgs, ui: { getEditorText: () => state.editor },
    model: { provider: "fake", id: "cheap" },
    sessionManager: { getSessionId: () => state.id, getEntries: () => state.entries, getSessionName: () => state.name },
  };
  const pi = {
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
    sendMessage: (m, o) => sent.push({ m, o }),
  };
  const emit = async (name, event = {}) => { let out; for (const fn of handlers.get(name) ?? []) out = (await fn(event, ctx)) ?? out; return out; };
  return { pi, ctx, state, sent, emit };
}

async function rig() {
  const dir = tmp();
  let session;
  const runtime = new BindingRuntime({
    adapterId: "pi", adapterRevision: 1, capabilities: ["observe", "attention", "deliver", "deliver.interrupt", "injectContext", "injectContext.nextAction"],
    harnessPid: process.pid, session: { id: "s1", generation: 1 }, socketPath: path.join(dir, "b.sock"), registryDir: path.join(dir, "reg"),
    driver: { dispatch: (d) => session.dispatch(d) },
  });
  session = new PiSession(runtime);
  const f = fakePi();
  session.attach(f.pi);
  await runtime.start();
  const client = await BindingClient.connect(runtime.socketPath, { client: "t", role: "owner" });
  const events = [];
  client.onEvent((e) => events.push(e));
  await client.subscribe();
  const types = () => events.map((e) => e.type);
  const done = async () => { client.close(); await runtime.end("exit", 0); rmSync(dir, { recursive: true, force: true }); };
  return { runtime, session, client, events, types, done, ...f };
}

test("a pasted image path becomes a marker, and the image goes with the prompt that names it", () => {
  const dir = tmp();
  try {
    const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
    const [one, two, fake] = ["one.png", "two shots.png", "fake.png"].map((n) => path.join(dir, n));
    writeFileSync(one, png); writeFileSync(two, png); writeFileSync(fake, "text");
    const images = new PastedImages();
    const paste = (s) => images.input(`\x1b[200~${s}\x1b[201~`)?.data;
    for (const other of ["hello", fake, path.join(dir, "missing.png"), `see ${one}`, `${one}\n${two}`]) assert.equal(paste(other), undefined, other);
    assert.equal(images.input(one), undefined, "typed, not pasted");
    assert.equal(paste(one), "\x1b[200~[Image #1]\x1b[201~");
    assert.equal(paste(`'${two}' `), "\x1b[200~[Image #2]\x1b[201~");
    const image = { type: "image", data: png.toString("base64"), mimeType: "image/png" };
    assert.deepEqual(images.prompt({ text: "[Image #2] and [Image #2]" }), { action: "transform", text: "[Image #2] and [Image #2]", images: [image] });
    assert.deepEqual(images.prompt({ text: "[Image #1]", images: ["earlier"] }).images, ["earlier", image]);
    assert.equal(images.prompt({ text: "no image, or [Image #9]" }), undefined);
    rmSync(one);
    assert.deepEqual(images.prompt({ text: "look: [Image #1]" }), { action: "transform", text: `look: ${one}`, images: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a new empty session becomes a conversation at its first prompt; resume is immediate", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    await settle();
    assert.equal((await r.client.snapshot()).conversationId, null);
    assert.equal((await r.client.snapshot()).model, "fake/cheap");
    await r.emit("before_agent_start", { messageType: "user", prompt: "hi" });
    await r.emit("agent_start");
    await settle();
    assert.equal((await r.client.snapshot()).conversationId, "conv-1");
    const changed = r.events.find((e) => e.type === "conversation.changed");
    assert.equal(changed.data.reason, "start");
    assert.deepEqual(r.events.find((e) => e.type === "turn.started").data, { origin: "user" });

    await r.emit("session_shutdown", { reason: "resume" });
    r.state.id = "conv-0";
    r.state.entries = [{ type: "message", message: { role: "user" } }];
    await r.emit("session_start", { reason: "resume" });
    await settle();
    const snap = await r.client.snapshot();
    assert.equal(snap.conversationId, "conv-0");
    assert.equal(snap.ready, true);
    assert.ok(r.types().includes("ready.changed"));
  } finally { await r.done(); }
});

test("delivery waits for an empty editor and an idle agent, then is acknowledged at message_end", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    r.state.editor = "draft";
    const receipt = await r.client.deliver({ content: "hello", idempotencyKey: "k1" });
    await settle();
    assert.equal(r.sent.length, 0);
    assert.equal((await r.client.deliveryStatus(receipt.deliveryId)).state, "queued");
    r.state.editor = "";
    r.session.tick();
    await settle();
    assert.equal(r.sent.length, 1);
    const { m, o } = r.sent[0];
    assert.equal(m.customType, MESSAGE_TYPE);
    assert.equal(m.content, "hello");
    assert.deepEqual(o, { triggerTurn: true, deliverAs: "followUp" });
    // Dispatching into an empty new session confirms it, so the receipt names the conversation.
    assert.equal((await r.client.snapshot()).conversationId, "conv-1");
    await r.emit("before_agent_start", { messageType: "custom", message: m });
    await r.emit("agent_start");
    await r.emit("message_end", { message: { role: "custom", customType: MESSAGE_TYPE, details: m.details } });
    await settle();
    const done = await r.client.deliveryStatus(receipt.deliveryId);
    assert.equal(done.state, "delivered");
    assert.equal(done.conversationId, "conv-1");
    assert.deepEqual(r.events.find((e) => e.type === "turn.started").data, { origin: "delivery", deliveryId: receipt.deliveryId });
  } finally { await r.done(); }
});

test("an interrupt steers into a running agent; an ordinary delivery waits for it to settle", async () => {
  const r = await rig();
  try {
    r.state.id = "conv-0";
    r.state.entries = [{ type: "message", message: { role: "user" } }];
    await r.emit("session_start", { reason: "resume" });
    await r.emit("before_agent_start", { messageType: "user" });
    r.state.idle = false;
    await r.emit("agent_start");
    await r.client.deliver({ content: "later", idempotencyKey: "a" });
    await settle();
    assert.equal(r.sent.length, 0);
    await r.client.deliver({ content: "now", idempotencyKey: "b", interrupt: true });
    await settle();
    assert.equal(r.sent.length, 1);
    assert.equal(r.sent[0].o.deliverAs, "steer");
    await r.emit("message_end", { message: { role: "custom", customType: MESSAGE_TYPE, details: r.sent[0].m.details } });
    r.state.idle = true;
    await r.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
    await r.emit("agent_settled", { aborted: false });
    await settle();
    assert.equal(r.sent.length, 2);
    assert.equal(r.sent[1].m.content, "later");
  } finally { await r.done(); }
});

test("a settled run that ended on a model error is a failed turn", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    await r.emit("before_agent_start", { messageType: "user" });
    await r.emit("agent_start");
    await r.emit("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "overloaded" }] });
    await r.emit("agent_settled", { aborted: false });
    await settle();
    const failed = r.events.find((e) => e.type === "turn.failed");
    assert.equal(failed.data.error.message, "overloaded");
    assert.ok(!r.types().includes("turn.completed"));
  } finally { await r.done(); }
});

test("attention from question tools and UI prompts; titles from session names", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    await r.emit("tool_execution_start", { toolName: "ask_user", toolCallId: "t1" });
    await r.emit("ui_prompt_start", { kind: "confirm" });
    await settle();
    const attention = (await r.client.snapshot()).attention;
    assert.deepEqual(attention.map((a) => [a.key, a.kind]).sort(), [["tool:t1", "question"], ["ui", "approval"]]);
    // An open UI prompt blocks delivery.
    await r.client.deliver({ content: "x", idempotencyKey: "k" });
    await settle();
    assert.equal(r.sent.length, 0);
    await r.emit("ui_prompt_end");
    await r.emit("tool_execution_end", { toolCallId: "t1" });
    await settle();
    assert.deepEqual((await r.client.snapshot()).attention, []);
    assert.equal(r.sent.length, 1);
    await r.emit("session_info_changed", { name: "Fix the build" });
    await settle();
    const snap = await r.client.snapshot();
    assert.equal(snap.title, "Fix the build");
    assert.equal(snap.titleSource, "native");
  } finally { await r.done(); }
});

test("context: nextTurn and everyTurn at a run start, nextAction on a main tool result", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    await r.client.injectContext({ key: "a", content: "ONCE", scope: "nextTurn" });
    await r.client.injectContext({ key: "b", content: "ALWAYS", scope: "everyTurn" });
    const first = await r.emit("before_agent_start", { messageType: "user" });
    assert.equal(first.message.content, "ONCE\n\nALWAYS");
    assert.equal(first.message.display, false);
    const second = await r.emit("before_agent_start", { messageType: "user" });
    assert.equal(second.message.content, "ALWAYS");
    await r.client.injectContext({ key: "c", content: "ACT", scope: "nextAction" });
    assert.equal(await r.emit("tool_result", { parentToolCallId: "p", content: [] }), undefined);
    const patched = await r.emit("tool_result", { content: [{ type: "text", text: "out" }] });
    assert.equal(patched.content.length, 2);
    assert.match(patched.content[1].text, /ACT/);
    assert.equal(await r.emit("tool_result", { content: [] }), undefined);
  } finally { await r.done(); }
});

test("the first prompt of a new session waits briefly for a subscriber's context", async () => {
  const r = await rig();
  try {
    await r.emit("session_start", { reason: "startup" });
    // A subscriber reacts to conversation.changed by setting context.
    r.client.onEvent((e) => { if (e.type === "conversation.changed") void r.client.injectContext({ key: "id", content: "IDENTITY", scope: "nextTurn" }); });
    const out = await r.emit("before_agent_start", { messageType: "user" });
    assert.equal(out?.message?.content, "IDENTITY");
  } finally { await r.done(); }
});

test("plans: -e extension, private launch env, flags, resume, MCP file and refusals", async () => {
  const a = adapter();
  assert.ok(a, "pi adapter discovered");
  const dir = tmp();
  try {
    const base = { session: { id: "s9", generation: 2 }, executable: "pi", cwd: dir, mode: "managed", binding: { socket: path.join(dir, "b.sock") }, stateDir: dir };
    const plan = await prepare(a, { ...base, model: "fake/cheap", instructions: "Be brief", prompt: "start",
      toolPolicy: { allow: ["read", "jobs.search"] }, mcpServers: [{ name: "jobs", transport: "http", url: "http://127.0.0.1:1/mcp", headers: { Authorization: { env: "JOBS_TOKEN" } } }] }, { env: process.env });
    assert.equal(plan.argv[0], "pi");
    assert.deepEqual(plan.argv.slice(1, 3), ["-e", path.join(a.dir, "extension", "index.mjs")]);
    assert.deepEqual(plan.argv.slice(3), ["--model", "fake/cheap", "--append-system-prompt", "Be brief", "--tools", "read,mcp__jobs__search", "start"]);
    const launch = JSON.parse(plan.env.HB_PI_LAUNCH);
    assert.deepEqual(launch.session, base.session);
    assert.equal(launch.socket, base.binding.socket);
    assert.deepEqual(JSON.parse(readFileSync(launch.mcpFile, "utf8"))[0].headers, { Authorization: { env: "JOBS_TOKEN" } });
    const resume = await prepare(a, { ...base, conversationId: "abc" }, { env: process.env });
    assert.deepEqual(resume.argv.slice(-2), ["--session", "abc"]);
    const ne = await prepare(a, { ...base, extraArgs: ["--no-extensions"], mcpServers: [{ name: "s", transport: "http", url: "http://127.0.0.1:1/mcp" }] }, { env: process.env });
    assert.deepEqual(ne.argv.slice(3, 6), ["--no-extensions", "-e", "builtin:mcp"], "MCP support survives --no-extensions");
    // Pi's names: "-" and other non-identifier characters become "_", long ones get a hash.
    const named = await prepare(a, { ...base, toolPolicy: { allow: ["issue-tracker.finalize_resume", "s." + "t".repeat(80)] }, mcpServers: [{ name: "issue-tracker", transport: "http", url: "http://127.0.0.1:1/mcp" }] }, { env: process.env });
    const list = named.argv[named.argv.indexOf("--tools") + 1].split(",");
    assert.equal(list[0], "mcp__issue_tracker__finalize_resume");
    assert.equal(list[1].length, 64);
    assert.match(list[1], /^mcp__s__t+_[0-9a-f]{8}$/);
    await assert.rejects(prepare(a, { ...base, extraArgs: ["--session", "x"] }, { env: process.env }), (e) => e.code === "invalid_input");
    await assert.rejects(prepare(a, { ...base, prompt: "-x" }, { env: process.env }), (e) => e.code === "invalid_input");
    await assert.rejects(prepare(a, { ...base, required: ["observeInput"] }, { env: process.env }), (e) => e.code === "unsupported");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let pi = null;
try { pi = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim() || null; } catch { /* not installed */ }

test("delivery check against the installed Pi", { skip: pi ? false : "pi is not installed" }, async () => {
  const w = tmp();
  try {
    const r = await runCheck(adapter(), "delivery", { executable: pi, workdir: w, timeoutMs: 40000 }, { env: process.env });
    assert.equal(r.result, "pass", `${r.detail}\n${r.diagnostics ?? ""}`);
  } finally { rmSync(w, { recursive: true, force: true }); }
});
