#!/usr/bin/env node
// Writes a Claude Code plugin marketplace that serves claude processes nobody launched through
// the Bridge, with absolute paths to this installed adapter. Install it with the commands it
// prints. Re-run after moving or upgrading the Bridge.
//   node plugin/install.mjs [TARGET_DIR]     (default ~/.local/share/harness-bridge/claude-code-plugin)
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const adapter = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = path.resolve(process.argv[2] ?? path.join(os.homedir(), ".local", "share", "harness-bridge", "claude-code-plugin"));
const pluginDir = path.join(target, "plugins", "harness-bridge");
const q = (s) => JSON.stringify(s);
const hook = (listen) => `${q(process.execPath)} ${q(path.join(adapter, "hooks", "hook.mjs"))} --plugin${listen ? " --listen" : ""}`;
const sync = { type: "command", command: hook(false), timeout: 10 };
const wake = { type: "command", command: hook(true), asyncRewake: true, timeout: 604800 };
const on = (h) => [{ hooks: h }];

for (const d of [path.join(target, ".claude-plugin"), path.join(pluginDir, ".claude-plugin"), path.join(pluginDir, "hooks")]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(target, ".claude-plugin", "marketplace.json"), JSON.stringify({
  name: "harness-bridge", owner: { name: "harness-bridge" },
  plugins: [{ name: "harness-bridge", source: "./plugins/harness-bridge", description: "Harness Bridge binding for Claude Code sessions started outside a launcher" }],
}, null, 2));
writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({
  name: "harness-bridge", version: "1.0.0", description: "Hosts a Harness Bridge session binding for this Claude Code process so local applications can observe it and deliver messages to it.",
}, null, 2));
writeFileSync(path.join(pluginDir, "hooks", "hooks.json"), JSON.stringify({ hooks: {
  SessionStart: on([sync, wake]), Stop: on([sync, wake]), StopFailure: on([sync, wake]),
  PreToolUse: [{ matcher: "mcp__plugin_harness-bridge_bridge__receive_message", hooks: [sync] }],
  UserPromptSubmit: on([sync]), PostToolUse: on([sync]), PostToolUseFailure: on([sync]),
  PermissionRequest: on([sync]), PermissionDenied: on([sync]), SubagentStop: on([sync]), PreCompact: on([sync]), SessionEnd: on([sync]),
  Notification: [{ matcher: "elicitation_dialog|elicitation_complete|elicitation_response", hooks: [sync] }],
} }, null, 2));
writeFileSync(path.join(pluginDir, ".mcp.json"), JSON.stringify({ mcpServers: {
  bridge: { type: "stdio", command: process.execPath, args: [path.join(adapter, "mcp", "server.mjs"), "--plugin"] },
} }, null, 2));
console.log(`Wrote ${target}

Install into Claude Code (per account / CLAUDE_CONFIG_DIR):
  claude plugin marketplace add ${target}
  claude plugin install harness-bridge@harness-bridge

Or for one session only:
  claude --plugin-dir ${pluginDir}`);
