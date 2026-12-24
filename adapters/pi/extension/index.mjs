// Pi extension that hosts the Harness Bridge session binding inside the Pi process.
//
// Launched through the adapter's plan, it reads HB_PI_LAUNCH (and removes it from the
// environment, so a pi started from this one's tools never mistakes it for its own). Loaded any
// other way (installed in Pi's settings), it hosts a self-hosted binding for this pi.
import { readFileSync } from "node:fs";
import { BindingRuntime } from "harness-bridge/binding";
import { PiSession } from "./session.mjs";

const KEY = Symbol.for("harness-bridge.pi");
const BASE_CAPS = ["observe", "attention", "deliver", "deliver.interrupt", "injectContext", "injectContext.nextAction"];

function launchInfo() {
  const raw = process.env.HB_PI_LAUNCH;
  delete process.env.HB_PI_LAUNCH;
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// SecretRef {env: NAME} becomes ${NAME}, which Pi expands from its own environment.
const value = (v) => (typeof v === "string" ? v : "${" + v.env + "}");
const values = (o) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, value(v)]));
function mcpConfig(s) {
  const base = s.transport === "http" ? { url: s.url, headers: values(s.headers) } : { command: s.command, args: s.args ?? [], env: values(s.env) };
  return { ...base, exposure: "direct" };
}

export default async function harnessBridge(pi) {
  let state = globalThis[KEY];
  if (!state) {
    const launch = launchInfo();
    const runtime = new BindingRuntime({
      adapterId: "pi", adapterRevision: 1,
      capabilities: launch?.capabilities ?? BASE_CAPS,
      harnessPid: process.pid,
      ...(launch ? { session: launch.session, socketPath: launch.socket } : {}),
      cwd: process.cwd(), profile: process.env.PI_CODING_AGENT_DIR ?? null,
      driver: { dispatch: (d) => state.session.dispatch(d) },
    });
    let mcpServers = [];
    if (launch?.mcpFile) { try { mcpServers = JSON.parse(readFileSync(launch.mcpFile, "utf8")); } catch { /* reported below */ } }
    state = globalThis[KEY] = { runtime, session: new PiSession(runtime), mcpServers, loads: 0 };
    await runtime.start();
    Object.assign(process.env, runtime.env);
    setInterval(() => state.session.tick(), 1000).unref();
  }
  state.loads++;
  // Loaded twice in one cycle (installed globally and passed with -e): only the first attaches.
  if (state.attached) return;
  state.attached = true;
  pi.on("session_shutdown", () => { state.attached = false; });
  state.session.attach(pi);
  // Registrations are per load: Pi forgets them when it replaces the extension instance.
  for (const s of state.mcpServers) {
    try { pi.registerMcpServer(s.name, mcpConfig(s)); }
    catch (e) { state.runtime.adapterError({ code: "adapter_error", message: `MCP server ${s.name}: ${e instanceof Error ? e.message : String(e)}`, retryable: false }); }
  }
}
