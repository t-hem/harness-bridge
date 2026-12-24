// Finding this hook's Claude Code process and the binding that serves it, for plugin mode, where
// nothing was passed in by a launcher. Environment variables are deliberately not used: a claude
// started from another session's shell inherits them.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBindingForHarness, registryDir, ensureRegistryDir } from "harness-bridge/binding";

const here = path.dirname(fileURLToPath(import.meta.url));

function parent(pid) {
  try { const s = readFileSync(`/proc/${pid}/stat`, "utf8"); return Number(s.slice(s.lastIndexOf(")") + 2).split(" ")[1]) || null; }
  catch { return null; }
}

function isClaude(pid) {
  try {
    if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "claude") return true;
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return argv.slice(0, 2).some((a) => path.basename(a) === "claude" || /claude-code[\\/]cli\.(m?js)$/.test(a));
  } catch { return false; }
}

/**
 * Whether that claude runs headless (-p/--print). Print mode waits for async hooks, so a
 * listener would hold the run open forever; a headless run gets no binding at all.
 */
export function printMode(pid) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    for (const a of argv.slice(1)) {
      if (a === "--") break;
      if (a === "--print" || a === "-p") return true;
    }
  } catch { /* gone */ }
  return false;
}

/** The nearest Claude Code ancestor of this process. */
export function claudePid() {
  let pid = process.ppid;
  for (let i = 0; pid && pid > 1 && i < 16; i++, pid = parent(pid)) if (isClaude(pid)) return pid;
  return null;
}

export const hookSocketOf = (record) => record.socket.replace(/\.sock$/, ".hooks.sock");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The hook socket for this claude in plugin mode, starting a self-hosted binding if none serves
 * it. Returns null when a launcher's wrapper serves this claude (its own hooks handle events).
 */
export async function pluginHookSocket({ start = true } = {}) {
  const pid = claudePid();
  if (!pid || printMode(pid)) return null;
  const dir = ensureRegistryDir(registryDir());
  let record = findBindingForHarness(pid, dir);
  if (!record && start) {
    // One starter per claude process: the hooks of one event fire concurrently.
    const lock = path.join(dir, `claude-${pid}.starting`);
    let mine = false;
    try { closeSync(openSync(lock, "wx", 0o600)); mine = true; }
    catch { try { if (Date.now() - statSync(lock).mtimeMs > 15000) { rmSync(lock, { force: true }); closeSync(openSync(lock, "wx", 0o600)); mine = true; } } catch { /* another starter */ } }
    if (mine) {
      const child = spawn(process.execPath, [path.join(here, "..", "wrapper", "bind.mjs"), "--sidecar", "--harness-pid", String(pid), "--cwd", process.cwd()],
        { detached: true, stdio: "ignore", env: process.env });
      child.unref();
    }
    for (let i = 0; i < 60 && !record; i++) { await sleep(50); record = findBindingForHarness(pid, dir); }
    if (mine) rmSync(lock, { force: true });
  }
  if (!record || record.launchedBy !== "self") return null;
  return hookSocketOf(record);
}
