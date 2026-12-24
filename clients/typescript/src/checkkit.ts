// Building blocks for adapter checks: a local stand-in for the Anthropic Messages API (which
// several harnesses can be pointed at), a private tmux server, and the deliver-and-verify loop.
// Checks must not use the network, real credentials or the operator's harness configuration.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { BindingClient } from "./client.js";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface FakeModel {
  server: http.Server;
  /** Request bodies received on /v1/messages, in order. */
  seen: string[];
  origin: string;
}

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/**
 * Answers every Messages request with "ok". If the request carries a wake-up line naming a
 * `mcp__*__receive_message` tool (Claude Code's delivery path) and no tool result yet, it calls
 * that tool instead.
 */
export function fakeAnthropic(): Promise<FakeModel> {
  const seen: string[] = [];
  let n = 0;
  const send = (res: http.ServerResponse, stream: boolean, block: Block): void => {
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
    ] as const) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (!url.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      if (url.startsWith("/v1/messages/count_tokens")) { res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":1}'); return; }
      seen.push(body);
      let stream = false;
      try { stream = (JSON.parse(body) as { stream?: unknown }).stream === true; } catch { /* not JSON */ }
      const wake = /Call (mcp__[A-Za-z0-9_-]+__receive_message) with id ([A-Za-z0-9-]+)/.exec(body);
      const answered = body.includes('"tool_result"');
      send(res, stream, wake && !answered
        ? { type: "tool_use", id: `toolu_${n + 1}`, name: wake[1]!, input: { id: wake[2]! } }
        : { type: "text", text: "ok" });
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

export interface PrivateTmux {
  /** Start argv in a fresh pane with exactly env (nothing inherited). Returns the pane's session id. */
  start(env: Record<string, string>, argv: string[]): number;
  screen(): string;
  /** Kill the server and wait for every process of the pane's session to exit. */
  stop(): Promise<void>;
}

export function privateTmux(workdir: string): PrivateTmux {
  const sock = `${workdir}/tmux.sock`;
  const tmux = (...a: string[]): string => execFileSync("tmux", ["-S", sock, "-f", "/dev/null", ...a], { encoding: "utf8", timeout: 5000 });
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
      // Harnesses write their config while shutting down: wait for the whole session to exit.
      const alive = (): boolean => sid > 0 && spawnSync("pgrep", ["-s", String(sid)], { stdio: "ignore" }).status === 0;
      for (let w = 0; alive() && w < 5000; w += 100) await sleep(100);
      if (alive()) spawnSync("pkill", ["-KILL", "-s", String(sid)], { stdio: "ignore" });
      for (let w = 0; alive() && w < 2000; w += 100) await sleep(100);
    },
  };
}

/** Wait until something answers connect(), e.g. a binding socket. */
/**
 * Answers OpenAI-style requests with "ok": the Responses API (Codex) and Chat Completions
 * (Mistral Vibe and other OpenAI-compatible clients), streamed or not. Model listings get one
 * model named "cheap". Records request bodies like fakeAnthropic.
 */
export function fakeOpenAI(): Promise<FakeModel> {
  const seen: string[] = [];
  let n = 0;
  const sse = (res: http.ServerResponse, events: [string | null, unknown][]): void => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [event, data] of events) res.write((event ? `event: ${event}\n` : "") + `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
    res.end();
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      const url = (req.url ?? "").split("?")[0]!;
      if (req.method === "GET" && url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "cheap", object: "model", created: 0, owned_by: "fixture" }] }));
        return;
      }
      let parsed: { stream?: unknown } = {};
      try { parsed = JSON.parse(body) as { stream?: unknown }; } catch { /* not JSON */ }
      const stream = parsed.stream === true;
      if (url.endsWith("/responses")) {
        seen.push(body);
        const id = `resp_${++n}`, msg = `msg_${n}`;
        const item = { type: "message", role: "assistant", id: msg, status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] };
        const usage = { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 };
        sse(res, [
          ["response.created", { type: "response.created", response: { id } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: msg, output_index: 0, content_index: 0, delta: "ok" }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
          ["response.completed", { type: "response.completed", response: { id, usage } }],
        ]);
        return;
      }
      if (url.endsWith("/chat/completions")) {
        seen.push(body);
        const id = `chatcmpl_${++n}`, created = Math.floor(Date.now() / 1000);
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        if (!stream) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, object: "chat.completion", created, model: "cheap",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }));
          return;
        }
        const chunk = (delta: unknown, finish: string | null, extra = {}) => ({ id, object: "chat.completion.chunk", created, model: "cheap", choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
        // Usage in its own final chunk, as OpenAI sends it with stream_options.include_usage; Vibe needs it.
        sse(res, [[null, chunk({ role: "assistant", content: "ok" }, null)], [null, chunk({}, "stop")],
          [null, { id, object: "chat.completion.chunk", created, model: "cheap", choices: [], usage }], [null, "[DONE]"]]);
        return;
      }
      res.writeHead(404).end();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })));
}

export async function waitFor<T>(connect: () => Promise<T>, deadline: number, intervalMs = 200): Promise<T | null> {
  while (Date.now() < deadline) {
    try { return await connect(); } catch { await sleep(intervalMs); }
  }
  return null;
}

/** Deliver one marked message and wait for both pieces of evidence: the receipt and the model request. */
export async function deliverAndWait(client: BindingClient, model: FakeModel, deadline: number): Promise<{ ok: boolean; detail: string }> {
  const marker = "HBCHECK_" + randomUUID().replace(/-/g, "").slice(0, 12);
  const receipt = await client.deliver({ content: `Reply with one word. ${marker}`, idempotencyKey: "check-" + marker });
  let state = receipt.state;
  while (Date.now() < deadline) {
    state = (await client.deliveryStatus(receipt.deliveryId)).state;
    if (state === "delivered" && model.seen.some((b) => b.includes(marker))) return { ok: true, detail: "the model received the text and the receipt is delivered" };
    if (state === "failed") break;
    await sleep(250);
  }
  return { ok: false, detail: `receipt=${state} modelRequests=${model.seen.length} markerSeen=${model.seen.some((b) => b.includes(marker))}` };
}
