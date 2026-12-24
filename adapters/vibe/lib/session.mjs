// Maps Vibe's TUI <-> app-server JSON lines onto a BindingRuntime. The relay sees every frame in
// both directions; this class decides what each means and may inject frames of its own
// (deliveries). Pure logic over a send function, so the tests drive it without Vibe.

// Requests that select the session the TUI shows, and what each means as a conversation change.
const SELECTIONS = {
  "session/start": "start", "session/resume": "resume", "session/continue": "resume",
  "session/fork": "fork", "session/history/clear": "clear",
};
// Callback kinds the TUI shows and waits on.
const KINDS = { approval: "approval", user_input: "question" };
const PREFIX = "hb-";

export class VibeSession {
  #rt;
  #toServer;
  #opening = new Map(); // client request id -> reason
  #session = null;
  #busy = false;
  #starting = null;     // a delivery enqueued and not yet started
  #open = new Map();    // callback entry id -> session id

  constructor(runtime, toServer) {
    this.#rt = runtime;
    this.#toServer = toServer;
  }

  fromClient(frame) {
    const p = frame.params ?? {};
    if (Object.hasOwn(SELECTIONS, frame.method) && p.attach !== false && p.kind !== "ephemeral") this.#opening.set(frame.id, SELECTIONS[frame.method]);
  }

  /** Returns false to keep a frame from the TUI (replies to our own requests). */
  fromServer(frame) {
    if (frame.method === undefined && typeof frame.id === "string" && frame.id.startsWith(PREFIX)) {
      const deliveryId = frame.id.slice(PREFIX.length);
      if (frame.error) {
        if (this.#starting === deliveryId) this.#starting = null;
        this.#busy = false;
        this.#rt.reject(deliveryId, { code: "adapter_error", message: String(frame.error.message ?? "Vibe refused the message"), retryable: true });
        this.#rt.setIdle();
      }
      return false;
    }
    if (frame.method === undefined && this.#opening.has(frame.id)) {
      const reason = this.#opening.get(frame.id);
      this.#opening.delete(frame.id);
      const s = frame.result?.state?.session;
      if (typeof s?.id === "string" && s.id) {
        if (s.id !== this.#session) this.#select(s, reason === "start" && this.#session ? "clear" : reason);
        else if (reason === "clear") this.#rt.setConversation(s.id, "clear");
      }
      this.#callbacks(frame.result?.state);
    }
    const p = frame.params ?? {};
    const mine = (sid) => sid !== undefined && sid === this.#session;
    switch (frame.method) {
      case "session/snapshot": this.#callbacks(p.state); break;
      case "session/updated":
        if (mine(p.sessionId)) for (const op of p.patch ?? []) {
          if (op.path === "/title") this.#rt.setTitle(typeof op.value === "string" && op.value ? op.value : null, "native");
          if (op.path === "/model" && typeof op.value === "string") this.#rt.setModel(op.value);
        }
        break;
      case "history/entryAdded": {
        const e = p.entry ?? {};
        if (mine(p.sessionId) && e.role === "user" && typeof e.id === "string") this.#rt.acknowledge(e.id);
        this.#callback(p.sessionId, e);
        break;
      }
      case "history/entryUpdated":
        if (this.#open.has(p.entryId)) for (const op of p.patch ?? []) {
          const status = op.path === "/state" && op.value && typeof op.value === "object" ? op.value.status : op.path === "/state/status" ? op.value : null;
          if (status && status !== "open") { this.#open.delete(p.entryId); this.#rt.attentionResolved(p.entryId); break; }
        }
        break;
      case "turn/started": {
        const t = p.turn ?? {};
        if (!mine(t.sessionId ?? p.sessionId)) break;
        this.#busy = true;
        const delivery = this.#starting && t.inputEntryId === this.#starting ? this.#starting : null;
        if (delivery) this.#starting = null;
        this.#rt.turnStarted(delivery ? "delivery" : typeof t.inputEntryId === "string" ? "user" : "unknown", delivery ?? undefined);
        break;
      }
      case "turn/completed": {
        const t = p.turn ?? {};
        const sid = t.sessionId ?? p.sessionId;
        // A turn that ends, however it ends, is no longer waiting on anything.
        for (const [id, owner] of this.#open) if (owner === sid) { this.#open.delete(id); this.#rt.attentionResolved(id); }
        if (!mine(sid)) break;
        this.#busy = false;
        if (t.status === "failed") this.#rt.turnFailed({ code: "adapter_error", message: String(t.error?.message ?? "The model request failed"), retryable: true });
        else this.#rt.turnCompleted();
        break;
      }
    }
    return true;
  }

  #select(s, reason) {
    this.#session = s.id;
    this.#busy = false;
    this.#rt.setConversation(s.id, reason);
    this.#rt.setTitle(typeof s.title === "string" && s.title ? s.title : null, "native");
    if (typeof s.model === "string") this.#rt.setModel(s.model);
    this.#rt.setReady(true);
    this.#rt.setIdle();
  }

  #callback(sessionId, entry) {
    if (entry?.type !== "callback") return;
    const kind = KINDS[entry.detail?.kind];
    const open = entry.state?.status === "open";
    if (open && kind && !this.#open.has(entry.id)) { this.#open.set(entry.id, sessionId); this.#rt.attentionRequested(entry.id, kind); }
    if (!open && this.#open.has(entry.id)) { this.#open.delete(entry.id); this.#rt.attentionResolved(entry.id); }
  }

  /** A snapshot (or a session/* reply) restates the session's open callbacks. */
  #callbacks(state) {
    if (!state || typeof state.session !== "object" || !state.session) return;
    const sid = state.session.id;
    const listed = new Set((state.activeCallbacks ?? []).map((c) => c?.id));
    for (const [id, owner] of this.#open) if (owner === sid && !listed.has(id)) { this.#open.delete(id); this.#rt.attentionResolved(id); }
    for (const c of state.activeCallbacks ?? []) this.#callback(sid, c);
  }

  /** Called by the runtime's pump. */
  async dispatch(d) {
    if (!this.#session || this.#busy || this.#starting) return "deferred";
    this.#starting = d.deliveryId;
    this.#busy = true;
    this.#toServer({ jsonrpc: "2.0", id: PREFIX + d.deliveryId, method: "session/turn/enqueue", params: { sessionId: this.#session, idempotencyKey: d.deliveryId,
      entries: [{ entryId: d.deliveryId, role: "user", content: [{ type: "text", text: d.content }] }] } });
    return "dispatched";
  }
}
