// Shared by this adapter's checks: a local stand-in for the Anthropic Messages API, an isolated
// Claude Code config, a private tmux server, and teardown that waits for the pane's processes.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function fakeAnthropic() {
  const seen = [];
  let n = 0;
  const send = (res, stream, block) => {
    const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
    const message = { id: `msg_${++n}`, type: "message", role: "assistant", model: "cheap", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
    if (!stream) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop })); return; }
    const start = block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} };
    const delta = block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [event, data] of [
      ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: start }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }],
    ]) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (!req.url.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      if (req.url.startsWith("/v1/messages/count_tokens")) { res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}'); return; }
      seen.push(body);
      const stream = JSON.parse(body).stream === true;
      const wake = /Call (mcp__[A-Za-z0-9_-]+__receive_message) with id ([A-Za-z0-9-]+)/.exec(body);
      const answered = body.includes('"tool_result"');
      send(res, stream, wake && !answered
        ? { type: "tool_use", id: `toolu_${n + 1}`, name: wake[1], input: { id: wake[2] } }
        : { type: "text", text: "ok" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, origin: `http://127.0.0.1:${server.address().port}` })));
}

/** An isolated CLAUDE_CONFIG_DIR that skips onboarding, the API key prompt and the trust dialog (hooks need trust). */
export function isolatedConfig(workdir) {
  const config = path.join(workdir, "claude-config");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const key = "sk-ant-fixture-" + randomUUID().replace(/-/g, "").slice(0, 20);
  writeFileSync(path.join(config, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true,
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [workdir]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  return { config, key };
}

export function privateTmux(workdir) {
  const sock = path.join(workdir, "tmux.sock");
  const tmux = (...a) => execFileSync("tmux", ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8", timeout: 5000 });
  let sid = 0;
  return {
    start(env, argv) {
      tmux("new-session", "-d", "-s", "check", "-x", "160", "-y", "45", "-c", workdir, "/usr/bin/env", "-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv);
      tmux("set-option", "-t", "check", "remain-on-exit", "on");
      sid = Number(tmux("display", "-p", "-t", "check", "#{pane_pid}").trim());
      return sid;
    },
    screen() { try { return tmux("capture-pane", "-p", "-t", "check").replace(/\n+$/, ""); } catch { return ""; } },
    async stop() {
      try { tmux("kill-server"); } catch { /* gone */ }
      // Wait for the pane's whole session to exit: Claude Code writes its config while shutting down.
      const alive = () => sid > 0 && spawnSync("pgrep", ["-s", String(sid)], { stdio: "ignore" }).status === 0;
      for (let w = 0; alive() && w < 5000; w += 100) await sleep(100);
      if (alive()) spawnSync("pkill", ["-KILL", "-s", String(sid)], { stdio: "ignore" });
      for (let w = 0; alive() && w < 2000; w += 100) await sleep(100);
    },
  };
}

export function baseEnv(workdir, model, config, key) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color", XDG_RUNTIME_DIR: workdir,
    CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: model.origin, ANTHROPIC_API_KEY: key,
    DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" };
}

/** Deliver one marked message as owner and wait for both pieces of evidence. */
export async function deliverAndWait(client, model, deadline) {
  const marker = "HBCHECK_" + randomUUID().replace(/-/g, "").slice(0, 12);
  const receipt = await client.deliver({ content: `Reply with one word. ${marker}`, idempotencyKey: "check-1" });
  let state = receipt.state;
  while (Date.now() < deadline) {
    state = (await client.deliveryStatus(receipt.deliveryId)).state;
    if (state === "delivered" && model.seen.some((b) => b.includes(marker))) return { ok: true, detail: "the model received the text and the receipt is delivered" };
    if (state === "failed") break;
    await sleep(250);
  }
  return { ok: false, detail: `receipt=${state} modelRequests=${model.seen.length} markerSeen=${model.seen.some((b) => b.includes(marker))}` };
}
