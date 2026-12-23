// The adapter-internal channel between Claude Code's hook and MCP processes and the wrapper that
// hosts the binding. One JSON request line, one JSON reply line, then close. Not part of the
// Bridge contract; only this adapter's own processes speak it.
import net from "node:net";

export function ask(socketPath, request, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let buf = "";
    const timer = timeoutMs > 0 ? setTimeout(() => { sock.destroy(); reject(new Error("timeout")); }, timeoutMs) : null;
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(request) + "\n"));
    sock.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl >= 0) { if (timer) clearTimeout(timer); sock.end(); try { resolve(JSON.parse(buf.slice(0, nl))); } catch (e) { reject(e); } }
    });
    sock.on("error", (e) => { if (timer) clearTimeout(timer); reject(e); });
    sock.on("close", () => { if (timer) clearTimeout(timer); if (!buf.includes("\n")) reject(new Error("closed")); });
  });
}

export async function readStdin() {
  let s = "";
  process.stdin.setEncoding("utf8");
  for await (const c of process.stdin) s += c;
  return s;
}
