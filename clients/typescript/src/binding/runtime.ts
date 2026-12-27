// The session binding runtime for adapters written in Node. It implements everything in the
// binding protocol that is not harness-specific: the socket, hello and roles, request validation,
// the sequenced event buffer, subscriptions, the idempotent delivery queue and its dispatch rules,
// context slots, the registry record and whoami. The adapter supplies a HarnessDriver that types
// into the harness and reports what it observes through the runtime's methods.
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Attention, BindingRecord, BridgeError, Receipt, SessionRef, SnapshotResult } from "../generated/contract.js";
import type { EventDataMap, EventType } from "../events.js";
import { LineSplitter, encodeFrame, isObject } from "../framing.js";
import { check } from "../validate.js";
import { MAX_SOCKET_PATH, ensureRegistryDir, registryDir, removeRecord, shortSocketDir, writeRecord } from "./registry.js";
import { descendsFrom, peerPids } from "./peer.js";

export const BRIDGE_VERSION = "1.0.0-rc.10";
const BRIDGE_MAJOR = 1;
const BUFFER_MIN_EVENTS = 1000;
const BUFFER_MIN_MS = 10 * 60_000;
const MAX_QUEUED = 100;

export interface Dispatch {
  deliveryId: string;
  content: string;
  /** The conversation the caller expected, or null if bound only to the generation. */
  conversationId: string | null;
  interrupt: boolean;
}

export interface HarnessDriver {
  /**
   * Type the content into the harness as one user turn. Called only when the runtime believes the
   * harness is ready and idle (or for an interrupt). Resolve "dispatched" once the input has been
   * handed to the harness; call runtime.acknowledge() when the harness confirms it. Resolve
   * "deferred" to put it back in the queue (e.g. the operator started typing a draft).
   */
  dispatch(d: Dispatch): Promise<"dispatched" | "deferred">;
  /** Owner-forwarded terminal input, for adapters that need to see keystrokes. */
  observeInput?(data: Buffer): void;
}

export interface RuntimeOptions {
  adapterId: string;
  adapterRevision: number;
  capabilities: string[];
  harnessPid: number;
  driver: HarnessDriver;
  /** From prepareLaunch. Omit both for a self-hosted binding. */
  session?: SessionRef;
  socketPath?: string;
  registryDir?: string;
  cwd?: string | null;
  profile?: string | null;
  /** How long a dispatched delivery waits for acknowledgement before it is left uncertain. */
  ackTimeoutMs?: number;
}

interface Delivery {
  id: string;
  key: string;
  content: string;
  mode: "active" | "immediate";
  interrupt: boolean;
  conversationId: string | null;
  receipt: Receipt;
  order: number;
  ackTimer?: NodeJS.Timeout;
}

interface Conn {
  sock: net.Socket;
  role: "owner" | "subscriber" | null;
  subscribed: boolean;
  types: Set<string> | null;
}

type StoredEvent = { id: string; seq: number; type: string; session: SessionRef; conversationId: string | null; at: string; data: Record<string, unknown> };

class OpError extends Error {
  constructor(readonly error: BridgeError) { super(error.message); }
}
const err = (code: BridgeError["code"], message: string, retryable = false) => new OpError({ code, message, retryable });

export class BindingRuntime {
  readonly session: SessionRef;
  readonly socketPath: string;
  readonly launchedBy: "caller" | "self";
  #opts: RuntimeOptions;
  #dir: string;
  #server: net.Server | null = null;
  #conns = new Set<Conn>();
  #events: StoredEvent[] = [];
  #seq = 0;
  #conversationId: string | null = null;
  #title: string | null = null;
  #titleSource: "native" | "generated" | null = null;
  #model: string | null = null;
  #ready = false;
  #turn: "idle" | "busy" | "unknown" = "unknown";
  #attention = new Map<string, Attention>();
  #deliveries = new Map<string, Delivery>();
  #byKey = new Map<string, Delivery>();
  #order = 0;
  #inFlight: Delivery | null = null;
  #slots = new Map<string, { content: string; scope: "nextTurn" | "nextAction" | "everyTurn" }>();
  #hadActivity = false;
  #ended = false;
  #pumping = false;
  #contextWaiters = new Set<() => void>();

  constructor(opts: RuntimeOptions) {
    this.#opts = opts;
    this.#dir = opts.registryDir ?? registryDir();
    this.launchedBy = opts.session ? "caller" : "self";
    this.session = opts.session ?? { id: "self-" + randomUUID(), generation: 0 };
    // A self-hosted socket goes next to its record unless that path is too long for sun_path
    // (leaving room for adapters' sibling sockets such as "<id>.hooks.sock").
    const natural = path.join(this.#dir, `${this.session.id}.sock`);
    this.socketPath = opts.socketPath ?? (Buffer.byteLength(natural) <= MAX_SOCKET_PATH - 8 ? natural : path.join(shortSocketDir(), `${this.session.id}.sock`));
    this.#ready = false;
  }

  /** Environment to export into the harness so its hooks and MCP servers can find the binding. */
  get env(): Record<string, string> {
    return { HARNESS_BRIDGE_SOCKET: this.socketPath, HARNESS_BRIDGE_SESSION: this.session.id };
  }

  async start(): Promise<void> {
    // Linux truncates a longer path silently, which would leave a socket nobody can find.
    if (Buffer.byteLength(this.socketPath) > MAX_SOCKET_PATH) throw new Error(`Socket path is longer than ${MAX_SOCKET_PATH} bytes: ${this.socketPath}`);
    ensureRegistryDir(this.#dir);
    mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    rmSync(this.socketPath, { force: true });
    this.#server = net.createServer((sock) => this.#accept(sock));
    await new Promise<void>((resolve, reject) => {
      this.#server!.once("error", reject);
      this.#server!.listen(this.socketPath, () => resolve());
    });
    chmodSync(this.socketPath, 0o600);
    const record: BindingRecord = {
      session: this.session, adapterId: this.#opts.adapterId, socket: this.socketPath,
      harnessPid: this.#opts.harnessPid, bindingPid: process.pid, started: new Date().toISOString(), launchedBy: this.launchedBy,
    };
    writeRecord(record, this.#dir);
  }

  // ---- what the adapter reports -------------------------------------------------------------

  setConversation(conversationId: string, reason: EventDataMap["conversation.changed"]["reason"]): void {
    if (conversationId === this.#conversationId) return;
    const previous = this.#conversationId;
    this.#conversationId = conversationId;
    this.#emit("conversation.changed", { conversationId, previousConversationId: previous, reason });
    // Deliveries that named the old conversation can no longer be honoured.
    for (const d of this.#deliveries.values()) {
      if (d.receipt.state === "queued" && d.conversationId !== null && d.conversationId !== conversationId) {
        this.#settle(d, "failed", { code: "wrong_conversation", message: `The session switched from ${d.conversationId} to ${conversationId}`, retryable: false });
      }
    }
    this.#pump();
  }

  setTitle(title: string | null, source: "native" | "generated"): void {
    if (title === this.#title && source === this.#titleSource) return;
    this.#title = title;
    this.#titleSource = source;
    this.#emit("title.changed", { title, source });
  }

  setModel(model: string | null): void {
    if (model === this.#model) return;
    this.#model = model;
    this.#emit("model.changed", { model });
  }

  setReady(ready: boolean): void {
    if (ready === this.#ready) return;
    this.#ready = ready;
    this.#emit("ready.changed", { ready });
    this.#pump();
  }

  turnStarted(origin?: "user" | "delivery" | "unknown", deliveryId?: string): void {
    this.#turn = "busy";
    this.#hadActivity = true;
    const data: EventDataMap["turn.started"] = {};
    if (origin) data.origin = origin;
    if (deliveryId) data.deliveryId = deliveryId;
    this.#emit("turn.started", data);
  }

  turnCompleted(): void {
    this.#turn = "idle";
    this.#emit("turn.completed", {});
    this.#releaseInFlight();
    this.#pump();
  }

  turnFailed(error: BridgeError): void {
    this.#turn = "idle";
    this.#emit("turn.failed", { error });
    this.#releaseInFlight();
    this.#pump();
  }

  /** Idle without a turn event, e.g. at startup once the harness is ready for input. */
  setIdle(): void {
    if (this.#turn === "idle") return;
    this.#turn = "idle";
    this.#pump();
  }

  attentionRequested(key: string, kind: "approval" | "question"): void {
    const a: Attention = { key, kind, since: new Date().toISOString() };
    this.#attention.set(key, a);
    this.#emit("attention.requested", a);
  }

  attentionResolved(key?: string): void {
    const keys = key === undefined ? [...this.#attention.keys()] : this.#attention.has(key) ? [key] : [];
    for (const k of keys) { this.#attention.delete(k); this.#emit("attention.resolved", { key: k }); }
  }

  adapterError(error: BridgeError): void { this.#emit("adapter.error", { error }); }

  /** The harness confirmed this delivery's exact content as a user turn. */
  acknowledge(deliveryId: string, conversationId: string | null = this.#conversationId): void {
    const d = this.#deliveries.get(deliveryId);
    if (!d || d.receipt.state === "delivered" || d.receipt.state === "failed") return;
    clearTimeout(d.ackTimer);
    this.#hadActivity = true;
    if (d.conversationId !== null && conversationId !== d.conversationId) {
      this.#settle(d, "uncertain", { code: "wrong_conversation", message: `Acknowledged in ${conversationId ?? "an unknown conversation"}, not ${d.conversationId}`, retryable: false }, conversationId);
    } else this.#settle(d, "delivered", undefined, conversationId);
  }

  /** The harness definitively rejected a dispatched delivery. */
  reject(deliveryId: string, error: BridgeError): void {
    const d = this.#deliveries.get(deliveryId);
    if (!d || d.receipt.state === "delivered" || d.receipt.state === "failed") return;
    clearTimeout(d.ackTimer);
    this.#settle(d, "failed", error);
    if (this.#inFlight === d) this.#inFlight = null;
    this.#pump();
  }

  /**
   * The context to add at a turn start ("turn") or a tool result ("action"), in key order.
   * Consumes nextTurn slots at a turn and nextAction slots at either point.
   */
  takeContext(point: "turn" | "action"): string | null {
    const parts: string[] = [];
    for (const key of [...this.#slots.keys()].sort()) {
      const slot = this.#slots.get(key)!;
      const use = slot.scope === "everyTurn" ? point === "turn" : slot.scope === "nextAction" || point === "turn";
      if (!use) continue;
      parts.push(slot.content);
      if (slot.scope !== "everyTurn") this.#slots.delete(key);
    }
    return parts.length ? parts.join("\n\n") : null;
  }

  get conversationId(): string | null { return this.#conversationId; }

  /**
   * The harness may now accept a delivery it deferred (e.g. the operator cleared a draft).
   * Harmless when nothing is queued.
   */
  retryDeferred(): void { this.#pump(); }

  /**
   * Give subscribers a bounded chance to react to an event that was just emitted (typically the
   * conversation.changed that confirms a new conversation) before the harness reads context.
   * Resolves at once when no subscriber is attached, else at the first injectContext or after
   * timeoutMs. Use it only at a point where the harness waits for the adapter anyway.
   */
  awaitContext(timeoutMs = 300): Promise<void> {
    if (![...this.#conns].some((c) => c.subscribed)) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.#contextWaiters.delete(done); resolve(); };
      const timer = setTimeout(done, timeoutMs);
      this.#contextWaiters.add(done);
    });
  }

  /** The harness process ended. Emits session.ended, settles the queue and closes the socket. */
  async end(reason: "exit" | "signal" | "unknown", exitCode: number | null = null, signal: string | null = null): Promise<void> {
    if (this.#ended) return;
    this.#ended = true;
    for (const d of this.#deliveries.values()) {
      clearTimeout(d.ackTimer);
      if (d.receipt.state === "queued") this.#settle(d, "failed", { code: "not_found", message: "The session ended before delivery", retryable: false });
    }
    this.#emit("session.ended", { reason, exitCode, signal, hadActivity: this.#hadActivity });
    removeRecord(this.session.id, this.#dir);
    await new Promise<void>((resolve) => {
      for (const c of this.#conns) c.sock.end();
      if (!this.#server) return resolve();
      this.#server.close(() => resolve());
      setTimeout(() => { for (const c of this.#conns) c.sock.destroy(); }, 500).unref();
    });
    rmSync(this.socketPath, { force: true });
  }

  snapshot(): SnapshotResult {
    return {
      seq: this.#seq, conversationId: this.#conversationId, title: this.#title, titleSource: this.#titleSource,
      model: this.#model, profile: this.#opts.profile ?? null, cwd: this.#opts.cwd ?? null, harnessPid: this.#opts.harnessPid,
      ready: this.#ready, turn: this.#turn, attention: [...this.#attention.values()],
    };
  }

  // ---- events --------------------------------------------------------------------------------

  #emit<T extends EventType>(type: T, data: EventDataMap[T]): void {
    const event: StoredEvent = {
      id: randomUUID(), seq: ++this.#seq, type, session: this.session, conversationId: this.#conversationId,
      at: new Date().toISOString(), data: data as unknown as Record<string, unknown>,
    };
    this.#events.push(event);
    const cutoff = Date.now() - BUFFER_MIN_MS;
    while (this.#events.length > BUFFER_MIN_EVENTS && Date.parse(this.#events[0]!.at) < cutoff) this.#events.shift();
    for (const c of this.#conns) if (c.subscribed && (!c.types || c.types.has(type))) this.#send(c, { event });
  }

  // ---- delivery queue --------------------------------------------------------------------------

  #settle(d: Delivery, state: Receipt["state"], reason?: BridgeError, conversationId?: string | null): void {
    d.receipt = { deliveryId: d.id, state, conversationId: conversationId ?? d.receipt.conversationId ?? null, ...(reason ? { reason } : {}) };
    this.#emit("delivery.updated", d.receipt);
  }

  #releaseInFlight(): void {
    // A turn ended. A dispatched delivery still waiting for acknowledgement stays uncertain
    // (its timer keeps running), but it no longer blocks the queue.
    this.#inFlight = null;
  }

  #pump(): void {
    if (this.#pumping || this.#ended || this.#inFlight) return;
    const queued = [...this.#deliveries.values()].filter((d) => d.receipt.state === "queued");
    if (!queued.length) return;
    queued.sort((a, b) => (a.mode === b.mode ? a.order - b.order : a.mode === "immediate" ? -1 : 1));
    const interruptible = queued.find((d) => d.interrupt);
    const next = this.#ready && this.#turn === "idle" ? queued[0]! : this.#ready && interruptible ? interruptible : null;
    if (!next) return;
    if (next.conversationId !== null && next.conversationId !== this.#conversationId) {
      this.#settle(next, "failed", { code: "wrong_conversation", message: `The session is on ${this.#conversationId ?? "no conversation"}, not ${next.conversationId}`, retryable: false });
      return this.#pump();
    }
    this.#inFlight = next;
    this.#pumping = true;
    this.#opts.driver.dispatch({ deliveryId: next.id, content: next.content, conversationId: next.conversationId, interrupt: next.interrupt })
      .then((outcome) => {
        this.#pumping = false;
        if (outcome === "deferred") { this.#inFlight = null; return; }
        if (next.receipt.state === "queued") {
          this.#settle(next, "uncertain", undefined, this.#conversationId);
          next.ackTimer = setTimeout(() => { if (this.#inFlight === next) this.#inFlight = null; this.#pump(); }, this.#opts.ackTimeoutMs ?? 60_000);
          next.ackTimer.unref();
        }
      }, (e: unknown) => {
        this.#pumping = false;
        this.#inFlight = null;
        // Failing to hand input over is definitive only if the driver says so; anything else is unknown.
        this.#settle(next, "uncertain", { code: "unknown_outcome", message: `Dispatch failed: ${e instanceof Error ? e.message : String(e)}`, retryable: false });
        this.#pump();
      });
  }

  // ---- connections -----------------------------------------------------------------------------

  #accept(sock: net.Socket): void {
    const conn: Conn = { sock, role: null, subscribed: false, types: null };
    this.#conns.add(conn);
    const splitter = new LineSplitter();
    sock.on("data", (chunk) => {
      try { splitter.push(chunk, (line) => this.#onLine(conn, line)); }
      catch { sock.destroy(); }
    });
    sock.on("error", () => {});
    sock.on("close", () => this.#conns.delete(conn));
  }

  #send(c: Conn, frame: unknown): void {
    if (!c.sock.destroyed) c.sock.write(encodeFrame(frame));
  }

  #onLine(c: Conn, line: string): void {
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { return; }
    if (!isObject(frame) || typeof frame.requestId !== "string") return;
    const requestId = frame.requestId;
    const reply = (result: unknown) => this.#send(c, { requestId, ok: true, result });
    const fail = (e: BridgeError) => this.#send(c, { requestId, ok: false, error: e });
    try {
      const invalid = check("binding.schema.json#/$defs/Request", frame);
      if (invalid) throw err("invalid_input", `Invalid request: ${invalid}`);
      const result = this.#handle(c, frame as { op: string; args: Record<string, unknown>; sessionId?: string; generation?: number; conversationId?: string });
      if (result instanceof Promise) result.then(reply, (e: unknown) => fail(e instanceof OpError ? e.error : { code: "adapter_error", message: String(e), retryable: false }));
      else reply(result);
    } catch (e) {
      fail(e instanceof OpError ? e.error : { code: "adapter_error", message: e instanceof Error ? e.message : String(e), retryable: false });
    }
  }

  #handle(c: Conn, f: { op: string; args: Record<string, unknown>; sessionId?: string; generation?: number; conversationId?: string }): unknown {
    if (f.op === "hello") {
      if (c.role) throw err("invalid_input", "hello was already sent on this connection");
      const { role, bridgeMajor } = f.args as { role: "owner" | "subscriber"; bridgeMajor: number };
      if (bridgeMajor !== BRIDGE_MAJOR) throw err("unsupported", `Bridge major ${bridgeMajor} is not supported by this binding (${BRIDGE_MAJOR})`);
      if (role === "owner" && [...this.#conns].some((o) => o !== c && o.role === "owner")) throw err("busy", "Another owner is connected", true);
      c.role = role;
      return { adapterId: this.#opts.adapterId, adapterRevision: this.#opts.adapterRevision, bridgeVersion: BRIDGE_VERSION, session: this.session, capabilities: this.#opts.capabilities };
    }
    if (!c.role) throw err("invalid_input", "Send hello first");
    if (f.sessionId !== this.session.id) throw err("not_found", `This binding serves ${this.session.id}`);
    if (f.generation !== this.session.generation) throw err("wrong_generation", `Session ${this.session.id} is at generation ${this.session.generation}`);
    if (f.conversationId !== undefined && f.conversationId !== this.#conversationId) {
      throw err("wrong_conversation", `The session is on ${this.#conversationId ?? "no conversation"}, not ${f.conversationId}`);
    }
    switch (f.op) {
      case "snapshot": return this.snapshot();
      case "subscribe": {
        const { afterSeq, types } = f.args as { afterSeq?: number; types?: string[] };
        c.types = types ? new Set(types) : null;
        const oldest = this.#events[0]?.seq ?? this.#seq + 1;
        // A position this binding never issued (another lifetime) or one already trimmed is a gap.
        const gap = afterSeq !== undefined && (afterSeq > this.#seq || (afterSeq < oldest - 1 && afterSeq < this.#seq));
        // Reply first, then replay, so the client can apply the result before judging events.
        const replay = afterSeq !== undefined && !gap ? this.#events.filter((e) => e.seq > afterSeq && (!c.types || c.types.has(e.type))) : [];
        queueMicrotask(() => { c.subscribed = true; for (const e of replay) this.#send(c, { event: e }); });
        return { seq: this.#seq, gap };
      }
      case "unsubscribe": c.subscribed = false; return {};
      case "deliver": return this.#deliver(f.args as { content: string; idempotencyKey: string; mode?: "active" | "immediate"; interrupt?: boolean }, f.conversationId ?? null);
      case "deliveryStatus": {
        const d = this.#deliveries.get(String(f.args.deliveryId));
        if (!d) throw err("not_found", "Unknown delivery");
        return d.receipt;
      }
      case "injectContext": {
        if (!this.#opts.capabilities.includes("injectContext")) throw err("unsupported", "This binding cannot inject context");
        const { key, content, scope } = f.args as { key: string; content: string | null; scope: "nextTurn" | "nextAction" | "everyTurn" };
        if (scope === "nextAction" && !this.#opts.capabilities.includes("injectContext.nextAction")) throw err("unsupported", "nextAction context is not supported by this harness");
        if (content === null) this.#slots.delete(key); else this.#slots.set(key, { content, scope });
        for (const wake of this.#contextWaiters) wake();
        return { accepted: true };
      }
      case "whoami": {
        let pids: number[];
        try { pids = peerPids(c.sock); }
        catch (e) { throw err("forbidden", `The caller's process could not be verified: ${(e as Error).message}`); }
        if (!pids.some((p) => descendsFrom(p, this.#opts.harnessPid))) throw err("forbidden", "The caller is not a process of this harness session");
        return { session: this.session, conversationId: this.#conversationId, harnessPid: this.#opts.harnessPid };
      }
      case "observeInput": {
        if (c.role !== "owner") throw err("forbidden", "Only the owner may forward terminal input");
        if (!this.#opts.capabilities.includes("observeInput") || !this.#opts.driver.observeInput) throw err("unsupported", "This binding does not observe input");
        this.#opts.driver.observeInput(Buffer.from(String(f.args.data), "base64"));
        return {};
      }
      default: throw err("unsupported", `Unknown op ${f.op}`);
    }
  }

  #deliver(a: { content: string; idempotencyKey: string; mode?: "active" | "immediate"; interrupt?: boolean }, conversationId: string | null): Receipt {
    if (!this.#opts.capabilities.includes("deliver")) throw err("unsupported", "This binding cannot deliver");
    const mode = a.mode ?? "active";
    const interrupt = a.interrupt ?? false;
    if (interrupt && !this.#opts.capabilities.includes("deliver.interrupt")) throw err("unsupported", "This harness cannot interrupt a turn");
    const prior = this.#byKey.get(a.idempotencyKey);
    if (prior) {
      if (prior.content !== a.content || prior.mode !== mode || prior.interrupt !== interrupt) {
        throw err("conflict", `Idempotency key ${a.idempotencyKey} was used with different content`);
      }
      return prior.receipt;
    }
    if (this.#ended) throw err("not_found", "The session has ended");
    if ([...this.#deliveries.values()].filter((d) => d.receipt.state === "queued").length >= MAX_QUEUED) throw err("busy", "Too many queued deliveries", true);
    const d: Delivery = {
      id: "d-" + randomUUID(), key: a.idempotencyKey, content: a.content, mode, interrupt, conversationId,
      receipt: { deliveryId: "", state: "queued", conversationId: null }, order: this.#order++,
    };
    d.receipt.deliveryId = d.id;
    this.#deliveries.set(d.id, d);
    this.#byKey.set(d.key, d);
    queueMicrotask(() => this.#pump());
    return d.receipt;
  }
}
