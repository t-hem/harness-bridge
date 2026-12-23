// Helpers for adapter authors writing their control entry and checks in Node.
import type { BridgeError } from "./generated/contract.js";

export class AdapterError extends Error {
  constructor(readonly error: BridgeError) { super(error.message); }
}

export function adapterError(code: BridgeError["code"], message: string, retryable = false): AdapterError {
  return new AdapterError({ code, message, retryable });
}

async function readStdin(): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? JSON.parse(text) : {};
}

function respond(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + "\n");
}

type Handler = (request: never) => unknown;

/**
 * Implements the `<entry> <op>` convention: dispatches argv[2] to a handler with the stdin request
 * and prints one Response. Unknown ops answer unsupported. Exit status is 0 whenever a Response
 * was printed, as the contract requires.
 */
export async function runControl(handlers: Record<string, Handler>): Promise<void> {
  const op = process.argv[2] ?? "";
  try {
    const request = await readStdin();
    const handler = handlers[op];
    if (!handler) throw adapterError("unsupported", `Unknown control operation ${JSON.stringify(op)}`);
    respond({ ok: true, result: await (handler as (r: unknown) => unknown)(request) });
  } catch (e) {
    respond({ ok: false, error: e instanceof AdapterError ? e.error : { code: "adapter_error", message: e instanceof Error ? e.message : String(e), retryable: false } });
  }
}

/** Same convention for a check entry: no op argument, one CheckRequest on stdin. */
export async function runCheckEntry(handler: (request: { executable: string; workdir: string; timeoutMs: number }) => unknown): Promise<void> {
  try {
    const request = (await readStdin()) as { executable: string; workdir: string; timeoutMs: number };
    respond({ ok: true, result: await handler(request) });
  } catch (e) {
    respond({ ok: false, error: e instanceof AdapterError ? e.error : { code: "adapter_error", message: e instanceof Error ? e.message : String(e), retryable: false } });
  }
}
