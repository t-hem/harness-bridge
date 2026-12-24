// Client for one session binding. Handles hello, request/response correlation, event ordering,
// deduplication and resynchronisation (gap or sequence hole → snapshot).
import { randomUUID } from "node:crypto";
import { connectTransport } from "./transport.js";
import { isObject } from "./framing.js";
export const BRIDGE_MAJOR = 1;
export class BridgeRequestError extends Error {
    code;
    retryable;
    diagnosticRef;
    constructor(error) {
        super(error.message);
        this.name = "BridgeRequestError";
        this.code = error.code;
        this.retryable = error.retryable;
        this.diagnosticRef = error.diagnosticRef;
    }
}
export class BridgeConnectionError extends Error {
}
const SEEN_LIMIT = 4096;
export class BindingClient {
    hello;
    session;
    #transport;
    #pending = new Map();
    #eventHandlers = [];
    #resyncHandlers = [];
    #closeHandlers = [];
    #seen = new Set();
    #lastSeq = null;
    #resyncing = null;
    #lastSnapshot = null;
    #held = [];
    #timeoutMs;
    #closed = false;
    constructor(transport, hello, timeoutMs) {
        this.#transport = transport;
        this.hello = hello;
        this.session = hello.session;
        this.#timeoutMs = timeoutMs;
    }
    /** Connects and completes hello. Rejects with BridgeRequestError if the binding refuses. */
    static async connect(target, options) {
        const timeoutMs = options.timeoutMs ?? 10_000;
        const transport = await connectTransport(target, timeoutMs);
        const early = [];
        let route = (l) => early.push(l);
        transport.onLine((l) => route(l));
        const requestId = "hello-" + randomUUID();
        const reply = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new BridgeConnectionError("hello timed out")), timeoutMs);
            transport.onClose((e) => { clearTimeout(timer); reject(new BridgeConnectionError(e?.message ?? "closed during hello")); });
            route = (line) => {
                const frame = parse(line);
                if (frame && frame.requestId === requestId) {
                    clearTimeout(timer);
                    if (frame.ok === true && isObject(frame.result))
                        resolve(frame.result);
                    else
                        reject(isObject(frame.error) ? new BridgeRequestError(frame.error) : new BridgeConnectionError("malformed hello reply"));
                }
                else
                    early.push(line);
            };
        });
        transport.send({ requestId, op: "hello", args: { client: options.client, role: options.role, bridgeMajor: options.bridgeMajor ?? BRIDGE_MAJOR } });
        let result;
        try {
            result = await reply;
        }
        catch (e) {
            transport.close();
            throw e;
        }
        const client = new BindingClient(transport, result, timeoutMs);
        transport.onLine((l) => client.#onLine(l));
        transport.onClose((e) => client.#onClose(e));
        for (const l of early)
            client.#onLine(l);
        return client;
    }
    get capabilities() { return this.hello.capabilities; }
    get lastSeq() { return this.#lastSeq; }
    has(capability) { return this.hello.capabilities.includes(capability); }
    onEvent(handler) { this.#eventHandlers.push(handler); }
    /** Called after the client had to take a snapshot because it missed events. */
    onResync(handler) { this.#resyncHandlers.push(handler); }
    onClose(handler) { this.#closeHandlers.push(handler); }
    /**
     * apply runs synchronously when the response is read, before any frame after it, so state such as
     * the subscription's starting seq is in place before following events are judged.
     */
    async request(op, args, opts = {}) {
        if (this.#closed)
            throw new BridgeConnectionError("connection closed");
        const requestId = randomUUID();
        const frame = { requestId, op, sessionId: this.session.id, generation: this.session.generation, args };
        if (opts.conversationId !== undefined)
            frame.conversationId = opts.conversationId;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(requestId);
                reject(new BridgeRequestError({ code: "timeout", message: `${op} timed out`, retryable: true }));
            }, opts.timeoutMs ?? this.#timeoutMs);
            this.#pending.set(requestId, { resolve, reject, timer, apply: opts.apply });
            this.#transport.send(frame);
        });
    }
    async snapshot() {
        return (await this.request("snapshot", {}));
    }
    /**
     * Starts the event stream. With afterSeq, missed events are replayed if the binding still has
     * them; otherwise the client takes a snapshot, reports it through onResync and returns it.
     */
    async subscribe(args = {}) {
        let resync = null;
        const result = (await this.request("subscribe", args, {
            apply: (r) => {
                const { seq, gap } = r;
                if (args.afterSeq !== undefined && gap)
                    resync = this.#resync();
                else
                    this.#lastSeq = Math.max(this.#lastSeq ?? 0, args.afterSeq ?? seq);
            },
        }));
        if (!resync)
            return result;
        return { ...result, snapshot: await resync };
    }
    async unsubscribe() { await this.request("unsubscribe", {}); }
    async deliver(args, conversationId) {
        return (await this.request("deliver", args, { conversationId }));
    }
    async deliveryStatus(deliveryId) {
        return (await this.request("deliveryStatus", { deliveryId }));
    }
    async injectContext(args) {
        await this.request("injectContext", args);
    }
    async whoami() {
        return (await this.request("whoami", {}));
    }
    /** Owner only. Forwards terminal input the adapter needs to see (never broadcast to others). */
    async observeInput(data) {
        await this.request("observeInput", { data: data.toString("base64") });
    }
    close() { this.#transport.close(); }
    async #resync() {
        if (this.#resyncing) {
            await this.#resyncing;
            return this.#lastSnapshot;
        }
        const run = (async () => {
            const snapshot = await this.snapshot();
            this.#lastSnapshot = snapshot;
            this.#lastSeq = snapshot.seq;
            for (const h of this.#resyncHandlers)
                h(snapshot);
            // Events that arrived while the snapshot was in flight: keep only the newer ones, in order.
            const held = this.#held.sort((a, b) => a.seq - b.seq);
            this.#held = [];
            for (const e of held)
                if (e.seq === (this.#lastSeq ?? 0) + 1)
                    this.#emit(e);
        })();
        this.#resyncing = run.finally(() => { this.#resyncing = null; });
        await this.#resyncing;
        return this.#lastSnapshot;
    }
    #onLine(line) {
        const frame = parse(line);
        if (!frame)
            return;
        if (typeof frame.requestId === "string") {
            const p = this.#pending.get(frame.requestId);
            if (!p)
                return;
            this.#pending.delete(frame.requestId);
            clearTimeout(p.timer);
            if (frame.ok === true && isObject(frame.result)) {
                p.apply?.(frame.result);
                p.resolve(frame.result);
            }
            else if (isObject(frame.error))
                p.reject(new BridgeRequestError(frame.error));
            else
                p.reject(new BridgeConnectionError("malformed response"));
            return;
        }
        if (isObject(frame.event))
            this.#onEvent(frame.event);
    }
    #onEvent(event) {
        if (typeof event.id !== "string" || typeof event.seq !== "number")
            return;
        if (this.#seen.has(event.id))
            return;
        if (this.#resyncing) {
            this.#held.push(event);
            return;
        }
        if (this.#lastSeq !== null && event.seq <= this.#lastSeq)
            return;
        if (this.#lastSeq !== null && event.seq > this.#lastSeq + 1) {
            // A hole: something was lost. The snapshot supersedes everything up to its seq.
            this.#held.push(event);
            void this.#resync().catch(() => { });
            return;
        }
        this.#emit(event);
    }
    #emit(event) {
        this.#seen.add(event.id);
        if (this.#seen.size > SEEN_LIMIT)
            this.#seen.delete(this.#seen.values().next().value);
        this.#lastSeq = event.seq;
        for (const h of this.#eventHandlers)
            h(event);
    }
    #onClose(error) {
        if (this.#closed)
            return;
        this.#closed = true;
        for (const [, p] of this.#pending) {
            clearTimeout(p.timer);
            p.reject(new BridgeConnectionError(error?.message ?? "connection closed"));
        }
        this.#pending.clear();
        for (const h of this.#closeHandlers)
            h(error);
    }
}
function parse(line) {
    try {
        const v = JSON.parse(line);
        return isObject(v) ? v : null;
    }
    catch {
        return null;
    }
}
