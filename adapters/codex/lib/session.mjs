// Maps the Codex TUI <-> app-server JSON-RPC traffic onto a BindingRuntime. The wrapper sees every
// frame in both directions; this class decides what each means and may inject frames of its own
// (deliveries). Pure logic over two send functions, so the tests drive it without Codex.

// Server requests the TUI shows the operator and waits on. Dynamic tool calls and auth refreshes
// are answered by the client itself, so they are not listed.
const ASKS = {
  "item/commandExecution/requestApproval": "approval", "item/fileChange/requestApproval": "approval",
  "item/permissions/requestApproval": "approval", "execCommandApproval": "approval", "applyPatchApproval": "approval",
  "item/tool/requestUserInput": "question", "mcpServer/elicitation/request": "question",
};
const SELECT = new Set(["thread/start", "thread/resume", "thread/fork"]);
const PREFIX = "hb-";

export class CodexSession {
  #rt;
  #toServer;
  #selections = new Map(); // client request id -> method
  #asking = new Map();     // server request id -> thread id
  #thread = null;
  #turn = null;            // the active turn id on the selected thread
  #busy = false;
  #userTurn = false;       // the TUI sent turn/start and its turn has not started yet
  #starting = null;        // a delivery whose turn/start or steer is in flight
  #connected = false;

  /** toServer(frame) writes one JSON-RPC frame to the app-server. */
  constructor(runtime, toServer) {
    this.#rt = runtime;
    this.#toServer = toServer;
  }

  connected(on) {
    this.#connected = on;
    if (!on) { this.#rt.attentionResolved(); this.#rt.setReady(false); }
  }

  /** A frame from the TUI on its way to the app-server. Returns the frame to forward. */
  fromClient(frame) {
    if (SELECT.has(frame.method) && !frame.params?.ephemeral) this.#selections.set(frame.id, frame.method);
    if (frame.method === "turn/start" && frame.params?.threadId === this.#thread) { this.#busy = true; this.#userTurn = true; }
    if (!frame.method && this.#asking.has(frame.id)) { this.#asking.delete(frame.id); this.#rt.attentionResolved(String(frame.id)); }
    return frame;
  }

  /** A frame from the app-server. Returns false to keep it from the TUI (replies to our own requests). */
  fromServer(frame) {
    if (!frame.method && this.#selections.has(frame.id)) {
      const method = this.#selections.get(frame.id);
      this.#selections.delete(frame.id);
      const thread = frame.result?.thread;
      if (typeof thread?.id === "string" && thread.id && thread.id !== this.#thread) this.#select(thread, method);
      if (typeof frame.result?.model === "string") this.#rt.setModel(frame.result.model);
    }
    if (!frame.method && typeof frame.id === "string" && frame.id.startsWith(PREFIX)) {
      const deliveryId = frame.id.slice(PREFIX.length);
      if (frame.error) {
        if (this.#starting === deliveryId) this.#starting = null;
        this.#rt.reject(deliveryId, { code: "adapter_error", message: String(frame.error.message ?? "Codex refused the turn"), retryable: true });
        if (!this.#turn) { this.#busy = false; this.#rt.setIdle(); }
      }
      return false;
    }
    const p = frame.params ?? {};
    if (typeof frame.method === "string" && Object.hasOwn(ASKS, frame.method) && frame.id !== undefined) {
      this.#asking.set(frame.id, p.threadId);
      this.#rt.attentionRequested(String(frame.id), ASKS[frame.method]);
    }
    if (frame.method === "serverRequest/resolved" && this.#asking.has(p.requestId)) {
      this.#asking.delete(p.requestId);
      this.#rt.attentionResolved(String(p.requestId));
    }
    if (frame.method === "turn/completed") {
      // An interrupted turn takes its open prompts with it.
      for (const [id, owner] of this.#asking) if (owner === p.threadId) { this.#asking.delete(id); this.#rt.attentionResolved(String(id)); }
    }
    if (frame.method === "thread/name/updated" && p.threadId === this.#thread) this.#rt.setTitle(p.threadName || null, "native");
    if (this.#thread && p.threadId === this.#thread) {
      if (frame.method === "turn/started") {
        this.#busy = true;
        this.#turn = p.turn?.id ?? null;
        const delivery = this.#starting;
        this.#starting = null;
        const origin = delivery ? "delivery" : this.#userTurn ? "user" : "unknown";
        this.#userTurn = false;
        this.#rt.turnStarted(origin, delivery ?? undefined);
      }
      if (frame.method === "item/completed" && p.item?.type === "userMessage" && typeof p.item.clientId === "string")
        this.#rt.acknowledge(p.item.clientId);
      if (frame.method === "turn/completed") {
        this.#busy = false;
        this.#turn = null;
        // A failed turn is final; one Codex will retry arrives as an "error" notification instead.
        if (p.turn?.status === "failed") this.#rt.turnFailed({ code: "adapter_error", message: String(p.turn.error?.message ?? "The model request failed"), retryable: true });
        else this.#rt.turnCompleted();
      }
    }
    return true;
  }

  #select(thread, method) {
    const first = this.#thread === null;
    this.#thread = thread.id;
    this.#turn = null;
    this.#busy = false;
    const reason = method === "thread/resume" ? "resume" : method === "thread/fork" ? "fork" : first ? "start" : "clear";
    this.#rt.setConversation(thread.id, reason);
    this.#rt.setTitle(typeof thread.name === "string" && thread.name ? thread.name : null, "native");
    this.#rt.setReady(true);
    this.#rt.setIdle();
  }

  /** Called by the runtime's pump. */
  async dispatch(d) {
    if (!this.#connected || !this.#thread || this.#starting) return "deferred";
    const input = [{ type: "text", text: d.content, text_elements: [] }];
    if (this.#busy) {
      if (!d.interrupt || !this.#turn) return "deferred";
      this.#toServer({ id: PREFIX + d.deliveryId, method: "turn/steer",
        params: { threadId: this.#thread, expectedTurnId: this.#turn, clientUserMessageId: d.deliveryId, input } });
      return "dispatched";
    }
    this.#busy = true;
    this.#starting = d.deliveryId;
    this.#toServer({ id: PREFIX + d.deliveryId, method: "turn/start", params: { threadId: this.#thread, clientUserMessageId: d.deliveryId, input } });
    return "dispatched";
  }
}
