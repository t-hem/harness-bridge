// Client for one session binding. Handles hello, request/response correlation, event ordering,
// deduplication and resynchronisation (gap or sequence hole → snapshot).
import { randomUUID } from "node:crypto";
import { connectTransport, type Target, type Transport } from "./transport.js";
import { isObject } from "./framing.js";
import type {
  BridgeError, DeliverArgs, HelloResult, InjectContextArgs, Receipt, SessionRef, SnapshotResult,
  SubscribeArgs, SubscribeResult, WhoamiResult,
} from "./generated/contract.js";
import type { TypedEvent, UnknownEvent } from "./events.js";

export const BRIDGE_MAJOR = 1;

export class BridgeRequestError extends Error {
  readonly code: BridgeError["code"];
  readonly retryable: boolean;
  readonly diagnosticRef: string | undefined;
  constructor(error: BridgeError) {
    super(error.message);
    this.name = "BridgeRequestError";
    this.code = error.code;
    this.retryable = error.retryable;
    this.diagnosticRef = error.diagnosticRef;
  }
}

export class BridgeConnectionError extends Error {}

export interface ConnectOptions {
  client: string;
  role: "owner" | "subscriber";
  timeoutMs?: number;
  /** Only for tests of version refusal. */
  bridgeMajor?: number;
}

interface Pending { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; apply?: (result: Record<string, unknown>) => void }

type EventHandler = (event: TypedEvent | UnknownEvent) => void;
type ResyncHandler = (snapshot: SnapshotResult) => void;

const SEEN_LIMIT = 4096;

export class BindingClient {
  readonly hello: HelloResult;
  readonly session: SessionRef;
  #transport: Transport;
  #pending = new Map<string, Pending>();
  #eventHandlers: EventHandler[] = [];
  #resyncHandlers: ResyncHandler[] = [];
  #closeHandlers: ((error?: Error) => void)[] = [];
  #seen = new Set<string>();
  #lastSeq: number | null = null;
  #resyncing: Promise<void> | null = null;
  #lastSnapshot: SnapshotResult | null = null;
  #held: UnknownEvent[] = [];
  #timeoutMs: number;
  #closed = false;

  private constructor(transport: Transport, hello: HelloResult, timeoutMs: number) {
    this.#transport = transport;
    this.hello = hello;
    this.session = hello.session;
    this.#timeoutMs = timeoutMs;
  }

  /** Connects and completes hello. Rejects with BridgeRequestError if the binding refuses. */
  static async connect(target: Target, options: ConnectOptions): Promise<BindingClient> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const transport = await connectTransport(target, timeoutMs);
    const early: string[] = [];
    let route: (line: string) => void = (l) => early.push(l);
    transport.onLine((l) => route(l));
    const requestId = "hello-" + randomUUID();
    const reply = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new BridgeConnectionError("hello timed out")), timeoutMs);
      transport.onClose((e) => { clearTimeout(timer); reject(new BridgeConnectionError(e?.message ?? "closed during hello")); });
      route = (line) => {
        const frame = parse(line);
        if (frame && frame.requestId === requestId) {
          clearTimeout(timer);
          if (frame.ok === true && isObject(frame.result)) resolve(frame.result);
          else reject(isObject(frame.error) ? new BridgeRequestError(frame.error as unknown as BridgeError) : new BridgeConnectionError("malformed hello reply"));
        } else early.push(line);
      };
    });
    transport.send({ requestId, op: "hello", args: { client: options.client, role: options.role, bridgeMajor: options.bridgeMajor ?? BRIDGE_MAJOR } });
    let result: Record<string, unknown>;
    try { result = await reply; } catch (e) { transport.close(); throw e; }
    const client = new BindingClient(transport, result as unknown as HelloResult, timeoutMs);
    transport.onLine((l) => client.#onLine(l));
    transport.onClose((e) => client.#onClose(e));
    for (const l of early) client.#onLine(l);
    return client;
  }

  get capabilities(): readonly string[] { return this.hello.capabilities; }
  get lastSeq(): number | null { return this.#lastSeq; }
  has(capability: string): boolean { return this.hello.capabilities.includes(capability); }

  onEvent(handler: EventHandler): void { this.#eventHandlers.push(handler); }
  /** Called after the client had to take a snapshot because it missed events. */
  onResync(handler: ResyncHandler): void { this.#resyncHandlers.push(handler); }
  onClose(handler: (error?: Error) => void): void { this.#closeHandlers.push(handler); }

  /**
   * apply runs synchronously when the response is read, before any frame after it, so state such as
   * the subscription's starting seq is in place before following events are judged.
   */
  async request(op: string, args: Record<string, unknown>, opts: { conversationId?: string; timeoutMs?: number; apply?: (result: Record<string, unknown>) => void } = {}): Promise<Record<string, unknown>> {
    if (this.#closed) throw new BridgeConnectionError("connection closed");
    const requestId = randomUUID();
    const frame: Record<string, unknown> = { requestId, op, sessionId: this.session.id, generation: this.session.generation, args };
    if (opts.conversationId !== undefined) frame.conversationId = opts.conversationId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(requestId);
        reject(new BridgeRequestError({ code: "timeout", message: `${op} timed out`, retryable: true }));
      }, opts.timeoutMs ?? this.#timeoutMs);
      this.#pending.set(requestId, { resolve, reject, timer, apply: opts.apply });
      this.#transport.send(frame);
    });
  }

  async snapshot(): Promise<SnapshotResult> {
    return (await this.request("snapshot", {})) as unknown as SnapshotResult;
  }

  /**
   * Starts the event stream. With afterSeq, missed events are replayed if the binding still has
   * them; otherwise the client takes a snapshot, reports it through onResync and returns it.
   */
  async subscribe(args: SubscribeArgs = {}): Promise<SubscribeResult & { snapshot?: SnapshotResult }> {
    let resync: Promise<SnapshotResult> | null = null;
    const result = (await this.request("subscribe", args as Record<string, unknown>, {
      apply: (r) => {
        const { seq, gap } = r as unknown as SubscribeResult;
        if (args.afterSeq !== undefined && gap) resync = this.#resync();
        else this.#lastSeq = Math.max(this.#lastSeq ?? 0, args.afterSeq ?? seq);
      },
    })) as unknown as SubscribeResult;
    if (!resync) return result;
    return { ...result, snapshot: await (resync as Promise<SnapshotResult>) };
  }

  async unsubscribe(): Promise<void> { await this.request("unsubscribe", {}); }

  async deliver(args: DeliverArgs, conversationId?: string): Promise<Receipt> {
    return (await this.request("deliver", args as unknown as Record<string, unknown>, { conversationId })) as unknown as Receipt;
  }

  async deliveryStatus(deliveryId: string): Promise<Receipt> {
    return (await this.request("deliveryStatus", { deliveryId })) as unknown as Receipt;
  }

  async injectContext(args: InjectContextArgs): Promise<void> {
    await this.request("injectContext", args as unknown as Record<string, unknown>);
  }

  async whoami(): Promise<WhoamiResult> {
    return (await this.request("whoami", {})) as unknown as WhoamiResult;
  }

  /** Owner only. Forwards terminal input the adapter needs to see (never broadcast to others). */
  async observeInput(data: Buffer): Promise<void> {
    await this.request("observeInput", { data: data.toString("base64") });
  }

  close(): void { this.#transport.close(); }

  async #resync(): Promise<SnapshotResult> {
    if (this.#resyncing) { await this.#resyncing; return this.#lastSnapshot!; }
    const run = (async () => {
      const snapshot = await this.snapshot();
      this.#lastSnapshot = snapshot;
      this.#lastSeq = snapshot.seq;
      for (const h of this.#resyncHandlers) h(snapshot);
      // Events that arrived while the snapshot was in flight: keep only the newer ones, in order.
      const held = this.#held.sort((a, b) => a.seq - b.seq);
      this.#held = [];
      for (const e of held) if (e.seq === (this.#lastSeq ?? 0) + 1) this.#emit(e);
    })();
    this.#resyncing = run.finally(() => { this.#resyncing = null; });
    await this.#resyncing;
    return this.#lastSnapshot!;
  }

  #onLine(line: string): void {
    const frame = parse(line);
    if (!frame) return;
    if (typeof frame.requestId === "string") {
      const p = this.#pending.get(frame.requestId);
      if (!p) return;
      this.#pending.delete(frame.requestId);
      clearTimeout(p.timer);
      if (frame.ok === true && isObject(frame.result)) { p.apply?.(frame.result); p.resolve(frame.result); }
      else if (isObject(frame.error)) p.reject(new BridgeRequestError(frame.error as unknown as BridgeError));
      else p.reject(new BridgeConnectionError("malformed response"));
      return;
    }
    if (isObject(frame.event)) this.#onEvent(frame.event as unknown as UnknownEvent);
  }

  #onEvent(event: UnknownEvent): void {
    if (typeof event.id !== "string" || typeof event.seq !== "number") return;
    if (this.#seen.has(event.id)) return;
    if (this.#resyncing) { this.#held.push(event); return; }
    if (this.#lastSeq !== null && event.seq <= this.#lastSeq) return;
    if (this.#lastSeq !== null && event.seq > this.#lastSeq + 1) {
      // A hole: something was lost. The snapshot supersedes everything up to its seq.
      this.#held.push(event);
      void this.#resync().catch(() => {});
      return;
    }
    this.#emit(event);
  }

  #emit(event: UnknownEvent): void {
    this.#seen.add(event.id);
    if (this.#seen.size > SEEN_LIMIT) this.#seen.delete(this.#seen.values().next().value as string);
    this.#lastSeq = event.seq;
    for (const h of this.#eventHandlers) h(event as TypedEvent | UnknownEvent);
  }

  #onClose(error?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [, p] of this.#pending) { clearTimeout(p.timer); p.reject(new BridgeConnectionError(error?.message ?? "connection closed")); }
    this.#pending.clear();
    for (const h of this.#closeHandlers) h(error);
  }
}

function parse(line: string): Record<string, unknown> | null {
  try { const v: unknown = JSON.parse(line); return isObject(v) ? v : null; } catch { return null; }
}
