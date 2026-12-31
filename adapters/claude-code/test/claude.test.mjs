// Claude Code adapter: hook-event translation and the wake delivery against a real BindingRuntime
// (no Claude Code needed), launch plans, and the real delivery check when claude is installed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BindingRuntime } from "harness-bridge/binding";
import { discoverAdapters, prepare, runCheck } from "harness-bridge/host";
import { BindingClient } from "harness-bridge";
import { ClaudeSession, TOOL, lastModel, limitReset } from "../lib/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const adapter = () => discoverAdapters([path.resolve(here, "../..")]).byId("claude-code");
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "hb-claude-"));

async function rig(extraCaps = [], options = {}) {
  const dir = tmp();
  let session;
  const runtime = new BindingRuntime({
    adapterId: "claude-code", adapterRevision: 1, capabilities: ["launch", "observe", "attention", "deliver", "observeInput", ...extraCaps],
    harnessPid: process.pid, session: { id: "s1", generation: 1 }, socketPath: path.join(dir, "b.sock"), registryDir: path.join(dir, "reg"),
    driver: { dispatch: (d) => session.dispatch(d), observeInput: (b) => session.observeInput(b) },
  });
  session = new ClaudeSession(runtime, undefined, options);
  await runtime.start();
  const client = await BindingClient.connect(runtime.socketPath, { client: "t", role: "owner" });
  const events = [];
  client.onEvent((e) => events.push(e));
  await client.subscribe();
  const done = async () => { client.close(); await runtime.end("exit", 0); rmSync(dir, { recursive: true, force: true }); };
  return { runtime, session, client, events, done };
}

test("a startup session is reported only once a turn confirms it", async () => {
  const r = await rig();
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    await settle();
    assert.equal((await r.client.snapshot()).conversationId, null);
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    r.session.event({ hook_event_name: "Stop", session_id: "A" });
    await settle();
    assert.deepEqual(r.events.map((e) => e.type), ["conversation.changed", "turn.started", "turn.completed"]);
    assert.equal(r.events[0].data.reason, "start");
    // /clear starts B; it only counts once used.
    r.session.event({ hook_event_name: "SessionStart", session_id: "B", source: "clear" });
    assert.equal(r.runtime.conversationId, "A");
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "B" });
    assert.equal(r.runtime.conversationId, "B");
    // /resume of A is real immediately; compaction changes nothing.
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "resume" });
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "compact" });
    await settle();
    assert.deepEqual(r.events.filter((e) => e.type === "conversation.changed").map((e) => [e.data.conversationId, e.data.reason]), [["A", "start"], ["B", "clear"], ["A", "resume"]]);
  } finally { await r.done(); }
});

test("an automatic compaction leaves the turn busy, /compact leaves the session idle", async () => {
  const r = await rig();
  const compact = (trigger) => {
    r.session.event({ hook_event_name: "PreCompact", session_id: "A", trigger });
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "compact" });
  };
  const turn = async () => (await r.client.snapshot()).turn;
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    assert.equal(await turn(), "idle");
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    compact("auto");
    assert.equal(await turn(), "busy");
    r.session.event({ hook_event_name: "Stop", session_id: "A" });
    compact("manual");
    assert.equal(await turn(), "idle");
    // Esc ends a turn without a hook; /compact afterwards shows the session is idle.
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    compact("manual");
    assert.equal(await turn(), "idle");
    // That says nothing about the next compaction, even one without a PreCompact.
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "compact" });
    assert.equal(await turn(), "busy");
  } finally { await r.done(); }
});

test("attention: approvals, questions, subagents, elicitation, keystroke dismissal", async () => {
  const r = await rig();
  try {
    r.session.event({ hook_event_name: "PermissionRequest", tool_name: "Bash" });
    r.session.event({ hook_event_name: "PermissionRequest", tool_name: "AskUserQuestion", agent_id: "x" });
    let snap = await r.client.snapshot();
    assert.deepEqual(snap.attention.map((a) => [a.key, a.kind]).sort(), [["agent:x", "question"], ["main", "approval"]]);
    r.session.event({ hook_event_name: "PostToolUse", tool_name: "Bash" });
    snap = await r.client.snapshot();
    assert.deepEqual(snap.attention.map((a) => a.key), ["agent:x"]);
    r.session.event({ hook_event_name: "SubagentStop", agent_id: "x" });
    r.session.event({ hook_event_name: "Notification", notification_type: "elicitation_dialog" });
    assert.equal((await r.client.snapshot()).attention[0].key, "elicitation");
    r.session.event({ hook_event_name: "Notification", notification_type: "elicitation_complete" });
    assert.equal((await r.client.snapshot()).attention.length, 0);
    // Esc on a dialog fires no hook: the owner's forwarded keystroke clears it. Arrows do not.
    r.session.event({ hook_event_name: "PermissionRequest", tool_name: "Bash" });
    await r.client.observeInput(Buffer.from("\x1b[B"));
    assert.equal((await r.client.snapshot()).attention.length, 1);
    await r.client.observeInput(Buffer.from("\x1b"));
    assert.equal((await r.client.snapshot()).attention.length, 0);
  } finally { await r.done(); }
});

test("wake delivery: waits for a listener, wakes once, acknowledges only the exact content", async () => {
  const r = await rig();
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    const receipt = await r.client.deliver({ content: "Please review", idempotencyKey: "k1" });
    await settle();
    assert.equal((await r.client.deliveryStatus(receipt.deliveryId)).state, "queued", "no listener yet");
    let woke;
    r.session.listen((reply) => { woke = reply; }, () => {});
    await settle();
    assert.equal(woke.exit, 2);
    assert.match(woke.stderr, new RegExp(`${TOOL} with id ${receipt.deliveryId}`));
    assert.ok(woke.stderr.includes(`ToolSearch, query "select:${TOOL}"`), "says how to load the deferred tool");
    assert.equal(r.runtime.conversationId, "A", "a delivered first turn confirms the conversation");
    assert.equal(r.session.content(receipt.deliveryId), "Please review");
    assert.equal(r.session.content("other"), null);
    const result = (text) => ({ hook_event_name: "PostToolUse", tool_name: TOOL, tool_input: { id: receipt.deliveryId }, tool_response: [{ type: "text", text }] });
    r.session.event(result("tampered"));
    assert.equal((await r.client.deliveryStatus(receipt.deliveryId)).state, "uncertain");
    r.session.event(result("Please review"));
    assert.equal((await r.client.deliveryStatus(receipt.deliveryId)).state, "delivered");
    assert.equal(createHash("sha256").update("x").digest("hex").length, 64);
    const started = r.events.find((e) => e.type === "turn.started");
    assert.deepEqual(started.data, { origin: "delivery", deliveryId: receipt.deliveryId });
    // A second listener while one waits is told to exit.
    let first, second;
    r.session.listen((x) => { first = x; }, () => {});
    r.session.listen((x) => { second = x; }, () => {});
    assert.equal(first, undefined);
    assert.deepEqual(second, { exit: 0 });
  } finally { await r.done(); }
});

test("launch plans: hooks, MCP config with secret references, tool policy, resume", async () => {
  const a = adapter();
  const dir = tmp();
  try {
    const base = { session: { id: "s1", generation: 1 }, executable: "/usr/bin/claude", cwd: dir, mode: "managed", binding: { socket: path.join(dir, "b.sock") }, stateDir: dir,
      model: "opus", instructions: "Be brief", prompt: "Start",
      mcpServers: [{ name: "relay", transport: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: { env: "RELAY_TOKEN" } } }],
      toolPolicy: { allow: ["Read", "relay.post"] } };
    const plan = await prepare(a, base, { env: process.env });
    const args = plan.argv.slice(plan.argv.indexOf("--") + 1);
    assert.equal(args[0], "/usr/bin/claude");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.deepEqual(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 4), ["--tools", "Read", "--permission-mode", "dontAsk"]);
    assert.equal(args[args.indexOf("--allowedTools") + 1], `${TOOL},Read,mcp__relay__post`);
    assert.deepEqual(args.slice(-2), ["--", "Start"]);
    const mcp = JSON.parse(readFileSync(path.join(dir, "claude-mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.relay.headers.Authorization, "${RELAY_TOKEN}");
    assert.ok(mcp.mcpServers.harness_bridge.args[0].endsWith("mcp/server.mjs"));
    const settings = JSON.parse(readFileSync(path.join(dir, "claude-settings.json"), "utf8"));
    assert.equal(settings.hooks.Stop[0].hooks[1].asyncRewake, true);
    const resume = await prepare(a, { ...base, prompt: undefined, mode: "interactive", conversationId: "abc" }, { env: process.env });
    const rargs = resume.argv.slice(resume.argv.indexOf("--") + 1);
    assert.deepEqual(rargs.slice(-2), ["--resume", "abc"]);
    assert.ok(!rargs.includes("--strict-mcp-config"));
    await assert.rejects(prepare(a, { ...base, extraArgs: ["--settings", "x"] }, { env: process.env }), (e) => e.code === "invalid_input");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

let claude = null;
try { claude = execFileSync("sh", ["-c", "command -v claude"], { encoding: "utf8" }).trim() || null; } catch { claude = null; }

test("delivery check against the installed Claude Code", { skip: claude ? false : "claude is not installed" }, async () => {
  const w = tmp();
  try {
    const r = await runCheck(adapter(), "delivery", { executable: claude, workdir: w, timeoutMs: 60000 }, { env: process.env });
    assert.equal(r.result, "pass", `${r.detail}\n${r.diagnostics ?? ""}`);
  } finally { rmSync(w, { recursive: true, force: true }); }
});

test("injected context reaches the model through hook additionalContext", async () => {
  const r = await rig(["injectContext", "injectContext.nextAction"]);
  const ctx = (reply) => (reply.stdout ? JSON.parse(reply.stdout).hookSpecificOutput : null);
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "resume" });
    await r.client.injectContext({ key: "relay.identity", content: "You are @helper", scope: "everyTurn" });
    await r.client.injectContext({ key: "relay.inbox", content: "1 unread", scope: "nextAction" });
    // A subagent's tool call doesn't take it; the main conversation's next one does, once.
    assert.equal(r.session.event({ hook_event_name: "PostToolUse", tool_name: "Bash", agent_id: "sub1" }).stdout, undefined);
    assert.deepEqual(ctx(r.session.event({ hook_event_name: "PostToolUse", tool_name: "Bash" })),
      { hookEventName: "PostToolUse", additionalContext: "1 unread" });
    assert.equal(r.session.event({ hook_event_name: "PostToolUse", tool_name: "Bash" }).stdout, undefined);
    // everyTurn comes back at each prompt and after compaction.
    assert.equal(ctx(r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" })).additionalContext, "You are @helper");
    assert.equal(ctx(r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "compact" })).additionalContext, "You are @helper");
    await r.client.injectContext({ key: "relay.identity", content: null, scope: "everyTurn" });
    assert.equal(r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" }).stdout, undefined);
  } finally { await r.done(); }
});

test("the launch plan offers injectContext", () => {
  const manifest = JSON.parse(readFileSync(path.resolve(here, "../manifest.json"), "utf8"));
  assert.ok(manifest.capabilities.includes("injectContext") && manifest.capabilities.includes("injectContext.nextAction"));
});

test("PreToolUse allows only this adapter's own tool, under either name", async () => {
  const r = await rig();
  try {
    const allow = r.session.event({ hook_event_name: "PreToolUse", tool_name: TOOL });
    assert.equal(JSON.parse(allow.stdout).hookSpecificOutput.permissionDecision, "allow");
    assert.equal(r.session.event({ hook_event_name: "PreToolUse", tool_name: "Bash" }).stdout, undefined);
    assert.equal(r.session.event({ hook_event_name: "PreToolUse", tool_name: TOOL, agent_id: "sub" }).stdout, undefined);
  } finally { await r.done(); }
});

test("self-hosted check against the installed Claude Code (plugin, no launcher)", { skip: claude ? false : "claude is not installed" }, async () => {
  const w = tmp();
  try {
    const r = await runCheck(adapter(), "self-hosted", { executable: claude, workdir: w, timeoutMs: 60000 }, { env: process.env });
    assert.equal(r.result, "pass", `${r.detail}\n${r.diagnostics ?? ""}`);
  } finally { rmSync(w, { recursive: true, force: true }); }
});

test("the prompt that confirms a new conversation waits briefly for a subscriber's context", async () => {
  const r = await rig(["injectContext"]);
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "N", source: "startup" });
    r.client.onEvent((e) => { if (e.type === "conversation.changed") void r.client.injectContext({ key: "id", content: "You are @helper", scope: "nextTurn" }); });
    const reply = await r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "N" });
    assert.equal(JSON.parse(reply.stdout).hookSpecificOutput.additionalContext, "You are @helper");
    // Later prompts do not wait.
    const later = r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "N" });
    assert.ok(!(later instanceof Promise));
  } finally { await r.done(); }
});

test("headless claude -p with the plugin finishes and starts no binding", { skip: claude ? false : "claude is not installed" }, async () => {
  const { fakeAnthropic } = await import("harness-bridge/checkkit");
  const { isolatedConfig } = await import("../lib/checkkit.mjs");
  const { spawn } = await import("node:child_process");
  const { readdirSync } = await import("node:fs");
  const w = tmp();
  const model = await fakeAnthropic();
  try {
    const { config, key } = isolatedConfig(w);
    execFileSync(process.execPath, [path.resolve(here, "../plugin/install.mjs"), path.join(w, "plugin")], { stdio: "ignore" });
    const child = spawn(claude, ["-p", "--model", "cheap", "--plugin-dir", path.join(w, "plugin", "plugins", "harness-bridge"), "say hi"], {
      cwd: w, stdio: ["ignore", "pipe", "ignore"], timeout: 45000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: w, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: model.origin, ANTHROPIC_API_KEY: key, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    });
    const status = await new Promise((r) => child.on("exit", (code) => r(code)));
    assert.equal(status, 0);
    let entries = [];
    try { entries = readdirSync(path.join(w, "harness-bridge")); } catch { /* never created */ }
    assert.deepEqual(entries.filter((e) => !e.endsWith(".starting")), []);
  } finally { model.server.close(); rmSync(w, { recursive: true, force: true }); }
});

test("the model comes from SessionStart, then from the transcript's last main assistant entry at Stop", async () => {
  const r = await rig();
  const dir = tmp();
  const transcript = path.join(dir, "t.jsonl");
  const line = (o) => JSON.stringify(o) + "\n";
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup", model: "claude-opus-5-5" });
    await settle();
    assert.equal((await r.client.snapshot()).model, "claude-opus-5-5");
    // After /model: the main answer is on the new model; a subagent and a synthetic entry come later.
    writeFileSync(transcript, "partial line from before\n" + line({ type: "assistant", message: { model: "claude-opus-5-5" } })
      + line({ type: "user", message: { content: "hi" } })
      + line({ type: "assistant", message: { model: "claude-opus-5-6" } })
      + line({ type: "assistant", isSidechain: true, message: { model: "claude-haiku-5-5" } })
      + line({ type: "assistant", message: { model: "<synthetic>" } }));
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    r.session.event({ hook_event_name: "Stop", session_id: "A", transcript_path: transcript });
    await settle();
    assert.equal((await r.client.snapshot()).model, "claude-opus-5-6");
    assert.deepEqual(r.events.filter((e) => e.type === "model.changed").map((e) => e.data.model), ["claude-opus-5-5", "claude-opus-5-6"]);
    // The same model again, or an unreadable transcript, changes nothing.
    r.session.event({ hook_event_name: "Stop", session_id: "A", transcript_path: transcript });
    r.session.event({ hook_event_name: "Stop", session_id: "A", transcript_path: path.join(dir, "missing.jsonl") });
    await settle();
    assert.equal(r.events.filter((e) => e.type === "model.changed").length, 2);
  } finally { await r.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("lastModel reads only the tail of a large transcript", () => {
  const dir = tmp();
  try {
    const transcript = path.join(dir, "big.jsonl");
    const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(1000) } }) + "\n";
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { model: "old" } }) + "\n" + filler.repeat(2000));
    assert.equal(lastModel(transcript), null, "an entry beyond the tail is not found");
    writeFileSync(transcript, filler.repeat(2000) + JSON.stringify({ type: "assistant", message: { model: "new" } }) + "\n");
    assert.equal(lastModel(transcript), "new");
    assert.equal(lastModel(undefined), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** The entry Claude Code 2.1.358 writes when the account is at its limit. */
const limitEntry = (resetsAt) => JSON.stringify({ type: "assistant", error: "rate_limit", apiError: "usage_limit_reached",
  quotaLimits: { status: "rejected", resetsAt, rateLimitType: "seven_day" }, message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your weekly limit" }] } }) + "\n";

test("a usage limit holds deliveries until it resets, then a refused turn no longer counts as busy", async () => {
  const r = await rig([], { limitMarginMs: 100 });
  const dir = tmp();
  const transcript = path.join(dir, "t.jsonl");
  const hit = () => r.session.event({ hook_event_name: "StopFailure", session_id: "A", error: "rate_limit", transcript_path: transcript });
  const snap = () => r.client.snapshot();
  let woke = null;
  const listen = () => { woke = null; r.session.listen((x) => { woke = x; }, () => {}); };
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    const resetsAt = Math.ceil(Date.now() / 1000) + 1;
    writeFileSync(transcript, limitEntry(resetsAt));
    // The listener and the event are separate hook processes: either can arrive first.
    listen();
    const { deliveryId } = await r.client.deliver({ content: "Later", idempotencyKey: "k1" });
    hit();
    await settle();
    assert.equal(woke, null, "not delivered into the limit");
    assert.deepEqual([(await snap()).ready, (await snap()).turn], [false, "idle"]);
    // A prompt that Claude Code refuses without a hook.
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    assert.equal((await snap()).turn, "busy");
    await settle(resetsAt * 1000 + 250 - Date.now());
    assert.equal(woke?.exit, 2, "delivered after the reset");
    assert.match(woke.stderr, new RegExp(deliveryId));

    // An answered turn ends the hold early, e.g. after logging in to another account.
    writeFileSync(transcript, limitEntry(Math.ceil(Date.now() / 1000) + 3600));
    hit();
    listen();
    assert.equal((await snap()).ready, false);
    r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
    r.session.event({ hook_event_name: "Stop", session_id: "A" });
    assert.deepEqual([(await snap()).ready, (await snap()).turn], [true, "idle"]);
  } finally { await r.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("a limit error the transcript shows late still holds; an ordinary 429 holds only briefly", async () => {
  const r = await rig();
  const dir = tmp();
  const transcript = path.join(dir, "t.jsonl");
  const hit = () => r.session.event({ hook_event_name: "StopFailure", session_id: "A", error: "rate_limit", transcript_path: transcript });
  const ready = async () => (await r.client.snapshot()).ready;
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    r.session.listen(() => {}, () => {});
    writeFileSync(transcript, JSON.stringify({ type: "assistant", error: "rate_limit", message: { model: "<synthetic>" } }) + "\n");
    hit();
    assert.equal(await ready(), false);
    await settle(3000);
    assert.equal(await ready(), true);
    hit();
    await settle(200);
    writeFileSync(transcript, limitEntry(Math.ceil(Date.now() / 1000) + 3600));
    await settle(3000);
    assert.equal(await ready(), false);
  } finally { await r.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("a second refusal keeps the hold, and a prompt sent before the reset time was known still counts as refused", async () => {
  const r = await rig([], { limitMarginMs: 100 });
  const dir = tmp();
  const transcript = path.join(dir, "t.jsonl");
  const hit = () => r.session.event({ hook_event_name: "StopFailure", session_id: "A", error: "rate_limit", transcript_path: transcript });
  const prompt = () => r.session.event({ hook_event_name: "UserPromptSubmit", session_id: "A" });
  let woke = null;
  try {
    r.session.event({ hook_event_name: "SessionStart", session_id: "A", source: "startup" });
    prompt();
    writeFileSync(transcript, limitEntry(Math.ceil(Date.now() / 1000) + 3600));
    hit();
    r.session.listen((x) => { woke = x; }, () => {});
    const { deliveryId } = await r.client.deliver({ content: "Later", idempotencyKey: "k1" });
    prompt();
    writeFileSync(transcript, "");
    hit();
    await settle();
    assert.equal(woke, null, "the second refusal released nothing");
    assert.equal((await r.client.deliveryStatus(deliveryId)).state, "queued");
    // Refused without a hook while the transcript doesn't show the error yet.
    prompt();
    const resetsAt = Math.ceil(Date.now() / 1000) + 1;
    writeFileSync(transcript, limitEntry(resetsAt));
    await settle(resetsAt * 1000 + 800 - Date.now());
    assert.equal(woke?.exit, 2, "delivered after the reset");
    // After an ordinary 429, a turn that is still running stays busy.
    r.session.event({ hook_event_name: "Stop", session_id: "A" });
    writeFileSync(transcript, "");
    hit();
    prompt();
    await settle(3000);
    assert.equal((await r.client.snapshot()).turn, "busy");
  } finally { await r.done(); rmSync(dir, { recursive: true, force: true }); }
});

test("limitReset looks only at the last main assistant entry", () => {
  const dir = tmp();
  try {
    const transcript = path.join(dir, "t.jsonl");
    const answer = JSON.stringify({ type: "assistant", message: { model: "m" } }) + "\n";
    writeFileSync(transcript, answer + limitEntry(1798650000));
    assert.equal(limitReset(transcript), 1798650000000);
    writeFileSync(transcript, limitEntry(1798650000) + answer);
    assert.equal(limitReset(transcript), null);
    assert.equal(limitReset(undefined), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
