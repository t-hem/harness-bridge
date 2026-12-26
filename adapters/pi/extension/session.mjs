// Maps Pi's extension events onto a BindingRuntime. Pure logic over a `pi`-shaped object, so the
// tests drive it with a fake.
//
// Pi replaces extension instances on /new, /resume, /fork and /reload (session_shutdown for the
// old one, session_start for the new one), but the harness process and its binding live on. The
// PiSession is therefore per process; each extension instance attaches its `pi` to it.

import { PastedImages } from "./images.mjs";

export const MESSAGE_TYPE = "harness-bridge";
const CONTEXT_TYPE = "harness-bridge-context";
// Question tools that wait in the TUI for the operator's answer (pi-ask-user and alike).
const ASKING = new Set(["ask_user", "ask_question", "AskUserQuestion", "question"]);
const REASONS = { startup: "start", new: "clear", resume: "resume", fork: "fork" };

export class PiSession {
  #rt;
  #pi = null;
  #ctx = null;
  #prompts = 0;
  #pending = null;   // a new, still empty session's id: not a conversation until something is in it
  #starting = null;  // the delivery whose custom message starts or steers the next run
  #failure = null;
  #lastAborted = false;
  #images = new PastedImages();
  #unlisten = null;

  constructor(runtime) { this.#rt = runtime; }

  /** Attach one extension instance. */
  attach(pi) {
    this.#pi = pi;
    const on = (name, fn) => pi.on(name, (event, ctx) => fn(event ?? {}, ctx));
    on("session_start", (e, ctx) => this.#sessionStart(e, ctx));
    on("session_shutdown", (e) => this.#shutdown(e));
    on("session_info_changed", (e) => this.#rt.setTitle(typeof e.name === "string" && e.name ? e.name : null, "native"));
    on("model_select", (e) => this.#rt.setModel(modelName(e.model)));
    on("ui_prompt_start", (e) => { this.#prompts++; this.#rt.attentionRequested("ui", e.kind === "confirm" ? "approval" : "question"); });
    on("ui_prompt_end", () => { this.#prompts = Math.max(0, this.#prompts - 1); if (!this.#prompts) { this.#rt.attentionResolved("ui"); this.#rt.retryDeferred(); } });
    on("tool_execution_start", (e) => { if (ASKING.has(e.toolName)) this.#rt.attentionRequested("tool:" + e.toolCallId, "question"); });
    on("tool_execution_end", (e) => this.#rt.attentionResolved("tool:" + e.toolCallId));
    on("input", (e) => (e.source === "interactive" ? this.#images.prompt(e) : undefined));
    on("before_agent_start", (e) => this.#beforeAgentStart(e));
    on("agent_start", () => this.#agentStart());
    on("agent_end", (e) => this.#agentEnd(e));
    on("agent_settled", (e) => this.#settled(e));
    on("message_end", (e) => this.#messageEnd(e));
    on("tool_result", (e) => this.#toolResult(e));
  }

  /** Whether the operator is in the middle of something a delivery must not land on. */
  #busyOperator(ctx) {
    try { return this.#prompts > 0 || !!ctx.ui?.getEditorText?.() || ctx.hasPendingMessages(); }
    catch { return true; }
  }

  /** Called by the runtime's pump. */
  async dispatch(d) {
    const ctx = this.#ctx;
    if (!ctx || !this.#pi || this.#busyOperator(ctx) || (!ctx.isIdle() && !d.interrupt)) return "deferred";
    this.#confirmPending();
    this.#starting = d.deliveryId;
    this.#pi.sendMessage(
      { customType: MESSAGE_TYPE, content: d.content, details: { deliveryId: d.deliveryId }, display: true },
      { triggerTurn: true, deliverAs: d.interrupt ? "steer" : "followUp" },
    );
    return "dispatched";
  }

  /** Re-check deferred work: Pi has no event for an emptied editor, so this runs on a timer. */
  tick() { if (this.#ctx && !this.#busyOperator(this.#ctx)) this.#rt.retryDeferred(); }

  #confirmPending() {
    if (!this.#pending) return false;
    const { id, reason } = this.#pending;
    this.#pending = null;
    this.#rt.setConversation(id, reason);
    return true;
  }

  #sessionStart(e, ctx) {
    this.#ctx = ctx;
    this.#prompts = 0;
    this.#unlisten?.();
    this.#unlisten = safe(() => ctx.ui.onTerminalInput((data) => this.#images.input(data))) ?? null;
    const id = sessionId(ctx);
    const reason = REASONS[e.reason];
    if (id && reason) {
      // A started or cleared session is empty, and Pi writes it to disk only once it holds a message.
      if ((e.reason === "startup" || e.reason === "new") && !hasConversation(ctx)) this.#pending = { id, reason };
      else { this.#pending = null; this.#rt.setConversation(id, reason); }
    }
    // A session's name is its title. A new session has none, which clears the previous one.
    const name = safe(() => ctx.sessionManager.getSessionName());
    if (typeof name === "string" && name) this.#rt.setTitle(name, "native");
    else if (e.reason !== "reload" && this.#rt.snapshot().title !== null) this.#rt.setTitle(null, "native");
    this.#rt.setModel(modelName(ctx.model));
    this.#rt.setReady(true);
    if (ctx.isIdle()) this.#rt.setIdle();
  }

  async #shutdown(e) {
    this.#ctx = null;
    safe(() => this.#unlisten?.());
    this.#unlisten = null;
    this.#rt.attentionResolved();
    if (e.reason === "quit") await this.#rt.end("exit");
    else this.#rt.setReady(false);
  }

  async #beforeAgentStart(e) {
    const delivery = e.messageType === "custom" && e.message?.customType === MESSAGE_TYPE ? e.message.details?.deliveryId : undefined;
    // A typed prompt makes a new session a conversation; let subscribers react before context is read.
    if (this.#confirmPending()) await this.#rt.awaitContext();
    this.#origin = delivery ? { origin: "delivery", deliveryId: delivery } : { origin: e.messageType === "custom" ? "unknown" : "user" };
    const context = this.#rt.takeContext("turn");
    if (context) return { message: { customType: CONTEXT_TYPE, content: context, display: false } };
  }

  #origin = null;

  #agentStart() {
    this.#failure = null;
    const o = this.#origin ?? { origin: "unknown" };
    this.#origin = null;
    this.#rt.turnStarted(o.origin, o.deliveryId);
  }

  #agentEnd({ messages }) {
    const last = (messages ?? []).filter((m) => m.role === "assistant").at(-1);
    this.#failure = last?.stopReason === "error" ? (last.errorMessage || "The model request failed") : null;
  }

  #settled({ aborted }) {
    this.#rt.attentionResolved();
    // Settled: no automatic retry, compaction or queued continuation follows.
    if (this.#failure && !aborted) this.#rt.turnFailed({ code: "adapter_error", message: this.#failure, retryable: true });
    else this.#rt.turnCompleted();
    this.#failure = null;
  }

  #messageEnd({ message }) {
    if (!message) return;
    if (message.role === "custom" && message.customType === MESSAGE_TYPE) {
      const id = message.details?.deliveryId;
      if (id) this.#rt.acknowledge(id);
      if (id === this.#starting) this.#starting = null;
    } else if (message.role === "user" || message.role === "assistant") this.#confirmPending();
  }

  #toolResult(e) {
    if (e.parentToolCallId) return;
    const context = this.#rt.takeContext("action");
    if (!context) return;
    return { content: [...(Array.isArray(e.content) ? e.content : []), { type: "text", text: `\n\n<context>\n${context}\n</context>` }] };
  }
}

const safe = (fn) => { try { return fn(); } catch { return undefined; } };
const sessionId = (ctx) => { const id = safe(() => ctx.sessionManager.getSessionId()); return typeof id === "string" && id ? id : null; };
const hasConversation = (ctx) => !!safe(() => ctx.sessionManager.getEntries().some((x) => x.type === "message" && (x.message?.role === "user" || x.message?.role === "assistant")));
const modelName = (m) => (m && typeof m.id === "string" ? (m.provider ? `${m.provider}/${m.id}` : m.id) : null);
