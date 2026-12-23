// Two transports for one protocol: a binding's Unix socket, or a host service's WebSocket proxy of it.
import net from "node:net";
import WebSocket from "ws";
import { LineSplitter, encodeFrame, FrameError } from "./framing.js";

export interface Transport {
  send(frame: unknown): void;
  close(): void;
  onLine(handler: (line: string) => void): void;
  onClose(handler: (error?: Error) => void): void;
}

export type Target = string | { url: string; headers?: Record<string, string> };

export function connectTransport(target: Target, timeoutMs = 5000): Promise<Transport> {
  if (typeof target === "string" && !/^wss?:\/\//.test(target)) return unixTransport(target, timeoutMs);
  const { url, headers } = typeof target === "string" ? { url: target, headers: undefined } : target;
  return wsTransport(url, headers, timeoutMs);
}

function unixTransport(socketPath: string, timeoutMs: number): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connect timeout: ${socketPath}`)); }, timeoutMs);
    let lineHandler: (line: string) => void = () => {};
    let closeHandler: (error?: Error) => void = () => {};
    let closed = false;
    const finish = (error?: Error) => { if (!closed) { closed = true; closeHandler(error); } };
    const splitter = new LineSplitter();
    sock.on("data", (chunk) => {
      try { splitter.push(chunk, (l) => lineHandler(l)); }
      catch (e) { sock.destroy(); finish(e instanceof FrameError ? e : new Error(String(e))); }
    });
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.on("error", (e) => finish(e));
      sock.on("close", () => finish());
      resolve({
        send: (frame) => { if (!closed) sock.write(encodeFrame(frame)); },
        close: () => sock.end(),
        onLine: (h) => { lineHandler = h; },
        onClose: (h) => { closeHandler = h; },
      });
    });
    sock.once("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function wsTransport(url: string, headers: Record<string, string> | undefined, timeoutMs: number): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: timeoutMs, maxPayload: 4 * 1024 * 1024 + 1 });
    let lineHandler: (line: string) => void = () => {};
    let closeHandler: (error?: Error) => void = () => {};
    let closed = false;
    const finish = (error?: Error) => { if (!closed) { closed = true; closeHandler(error); } };
    // One WebSocket message carries one or more complete frames.
    ws.on("message", (data) => {
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      for (const line of text.split("\n")) if (line.trim()) lineHandler(line);
    });
    ws.once("open", () => {
      ws.on("error", (e) => finish(e));
      ws.on("close", () => finish());
      resolve({
        send: (frame) => { if (!closed) ws.send(encodeFrame(frame)); },
        close: () => ws.close(),
        onLine: (h) => { lineHandler = h; },
        onClose: (h) => { closeHandler = h; },
      });
    });
    ws.once("error", (e) => reject(e));
  });
}
