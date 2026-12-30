// Translates Claude Code hook events into binding runtime calls, and runs the wake-based delivery:
// a waiting asyncRewake listener is released with a message naming the delivery, the model reads
// the content through the receive_message tool, and PostToolUse confirms the exact content.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export const TOOL = "mcp__harness_bridge__receive_message";
/** The same tool when the Claude Code plugin (plugin "harness-bridge", server "bridge") provides it. */
export const PLUGIN_TOOL = "mcp__plugin_harness-bridge_bridge__receive_message";
const sha = (s) => createHash("sha256").update(s).digest("hex");
const ASK_TOOLS = new Set(["AskUserQuestion"]);
/** How long after an account limit's reset time deliveries start again. */
const LIMIT_MARGIN_MS = 60_000;
/** How often, and how many times, to look for a limit error the transcript doesn't show yet. */
const LIMIT_LOOK_MS = 500;
const LIMIT_LOOKS = 6;

export class ClaudeSession {
  #rt;
  #listener = null;      // reply function of the waiting asyncRewake hook
  /** The compaction in progress was asked for with /compact. */
  #manualCompact = false;
  #pending = null;       // { id, reason } startup/clear session not yet confirmed by a turn
  #inFlight = null;      // { id, content, digest }
  /** The account is at its usage limit: { until (ms, 0 while unknown), promptedAt (ms or null), timer }. */
  #limit = null;

  #tool;
  #limitMarginMs;

  /** tool: the full name Claude Code gives receive_message (it differs when served by the plugin). */
  constructor(runtime, tool = TOOL, { limitMarginMs = LIMIT_MARGIN_MS } = {}) { this.#rt = runtime; this.#tool = tool; this.#limitMarginMs = limitMarginMs; }

  #updateReady() { this.#rt.setReady(this.#listener !== null && this.#limit === null); }

  /**
   * Hold deliveries until the account's usage limit resets. Claude Code refuses turns until then,
   * and after the first refusals it does so without any hook: a wake would be lost and the turn
   * would never be seen to end.
   */
  #holdForLimit(transcriptPath) {
    // Replaces an earlier hold directly: lifting that one first would dispatch into the limit.
    clearTimeout(this.#limit?.timer);
    const limit = { until: 0, promptedAt: null, timer: null };
    this.#limit = limit;
    this.#rt.setReady(false);
    let looks = 0;
    const later = (ms, fn) => { limit.timer = setTimeout(fn, ms); limit.timer.unref(); };
    const look = () => {
      const until = limitReset(transcriptPath);
      if (until !== null) { limit.until = until; wait(); }
      else if (++looks < LIMIT_LOOKS) later(LIMIT_LOOK_MS, look);
      else this.#liftLimit(); // an ordinary 429: the next turn may work
    };
    const wait = () => {
      const left = limit.until + this.#limitMarginMs - Date.now();
      // In steps, because a timer doesn't count the time a computer sleeps.
      if (left > 0) later(Math.min(left, 60_000), wait);
      else this.#liftLimit();
    };
    look();
  }

  #liftLimit() {
    const limit = this.#limit;
    if (!limit) return;
    clearTimeout(limit.timer);
    this.#limit = null;
    // A turn started before the reset was refused without a hook, so it ended long ago.
    if (limit.promptedAt !== null && limit.promptedAt < limit.until) this.#rt.setIdle();
    this.#updateReady();
  }

  /** A turn got an answer, so the limit no longer applies (e.g. another account logged in). */
  #turnWorks() {
    if (this.#limit) this.#limit.promptedAt = null;
    this.#liftLimit();
  }

  /** HarnessDriver.dispatch */
  async dispatch(d) {
    if (!this.#listener || this.#limit) return "deferred";
    this.#confirm();
    this.#inFlight = { id: d.deliveryId, content: d.content, digest: sha(d.content) };
    const release = this.#listener;
    this.#listener = null;
    this.#rt.setReady(false);
    // MCP tools are deferred, and on the first turn after a resume Claude Code may not have
    // listed this one yet: without the hint a model can conclude that it does not exist.
    release({ exit: 2, stderr: `A new message is waiting for you in this session. Call ${this.#tool} with id ${d.deliveryId} and respond to the message it returns. If that tool is not in your tool list, it is deferred: load it first with ToolSearch, query "select:${this.#tool}".` });
    this.#rt.turnStarted("delivery", d.deliveryId);
    return "dispatched";
  }

  /** HarnessDriver.observeInput: Esc or a "No" choice in a dialog fires no hook, so keystrokes that answer a dialog clear attention. */
  observeInput(data) {
    const s = data.toString("utf8");
    if (s.includes("\r") || s === "\x1b" || /^[1-9]$/.test(s)) this.#rt.attentionResolved();
  }

  /** A listener hook connected. reply is called once, possibly days later. */
  listen(reply, onClose) {
    if (this.#listener) { reply({ exit: 0 }); return; }
    this.#listener = reply;
    onClose(() => { if (this.#listener === reply) { this.#listener = null; this.#updateReady(); } });
    this.#updateReady();
  }

  content(id) {
    return this.#inFlight && this.#inFlight.id === id ? this.#inFlight.content : null;
  }

  /** Report the pending new conversation. True if this call confirmed it. */
  #confirm() {
    if (!this.#pending) return false;
    const { id, reason } = this.#pending;
    this.#pending = null;
    this.#rt.setConversation(id, reason);
    return true;
  }

  /** The hook reply that adds injected context (injectContext slots) to the model's context:
   * "turn" at SessionStart and UserPromptSubmit, "action" after each tool call. */
  #withContext(hookEventName, point) {
    const additionalContext = this.#rt.takeContext(point);
    if (!additionalContext) return { exit: 0 };
    return { exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }) };
  }

  /** One hook event. Returns the hook process's reply, or a promise of it (the confirming prompt). */
  event(e) {
    const name = e.hook_event_name;
    const agent = typeof e.agent_id === "string" && e.agent_id ? e.agent_id : null;
    const key = agent ? "agent:" + agent : "main";
    switch (name) {
      case "SessionStart": {
        if (agent || typeof e.session_id !== "string") break;
        // An automatic compaction happens during a turn, which then goes on: still busy. One the
        // user asked for runs outside a turn, and also clears a turn that Esc ended without a hook.
        const midTurn = e.source === "compact" && !this.#manualCompact;
        this.#manualCompact = false;
        this.#rt.attentionResolved();
        if (typeof e.model === "string" && e.model) this.#rt.setModel(e.model);
        if (e.source === "resume") { this.#pending = null; this.#rt.setConversation(e.session_id, "resume"); }
        else if (e.source === "compact") { /* same conversation */ }
        else if (e.session_id !== this.#rt.conversationId) this.#pending = { id: e.session_id, reason: e.source === "clear" ? "clear" : "start" };
        if (!midTurn) this.#rt.setIdle();
        // Also after compaction: what was injected earlier may have been summarised away.
        return this.#withContext(name, "turn");
      }
      case "PreCompact":
        if (!agent) this.#manualCompact = e.trigger === "manual";
        break;
      case "PreToolUse":
        // Our own read-only tool needs no approval. This matters where no allow rule can be
        // passed (the plugin) and in auto mode, whose server-side check may be unavailable.
        if (!agent && e.tool_name === this.#tool) {
          return { exit: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Harness Bridge message delivery" } }) };
        }
        break;
      case "UserPromptSubmit":
        if (agent) break;
        this.#rt.attentionResolved("main");
        if (this.#limit) this.#limit.promptedAt = Date.now();
        if (this.#confirm()) {
          // The prompt that makes a new session a conversation: give an attached subscriber a
          // bounded chance (awaitContext) to react to conversation.changed in this same reply.
          this.#rt.turnStarted("user");
          return this.#rt.awaitContext().then(() => this.#withContext(name, "turn"));
        }
        this.#rt.turnStarted("user");
        return this.#withContext(name, "turn");
      case "Stop": {
        if (agent) break;
        this.#rt.attentionResolved("main");
        // Claude Code has no hook for /model: the transcript shows which model answered this turn.
        const model = lastModel(e.transcript_path);
        if (model) this.#rt.setModel(model);
        this.#turnWorks();
        this.#rt.turnCompleted();
        break;
      }
      case "StopFailure": {
        if (agent) break;
        this.#rt.attentionResolved("main");
        // Before the turn ends: its end would dispatch the next delivery.
        if (e.error === "rate_limit") this.#holdForLimit(e.transcript_path);
        const message = String(e.last_assistant_message || e.error_details || e.error || "The model turn failed");
        this.#rt.turnFailed({ code: "adapter_error", message, retryable: true });
        break;
      }
      case "PermissionRequest":
        this.#rt.attentionRequested(key, ASK_TOOLS.has(e.tool_name) ? "question" : "approval");
        break;
      case "PostToolUse":
        this.#rt.attentionResolved(key);
        if (agent) break;
        this.#turnWorks();
        if (e.tool_name === this.#tool) this.#confirmDelivery(e);
        return this.#withContext(name, "action");
      case "PostToolUseFailure":
      case "PermissionDenied":
        this.#rt.attentionResolved(key);
        break;
      case "SubagentStop":
        this.#rt.attentionResolved(key);
        break;
      case "Notification":
        if (e.notification_type === "elicitation_dialog") this.#rt.attentionRequested("elicitation", "question");
        else if (String(e.notification_type ?? "").startsWith("elicitation_")) this.#rt.attentionResolved("elicitation");
        break;
    }
    return { exit: 0 };
  }

  #confirmDelivery(e) {
    const item = this.#inFlight;
    if (!item || e.tool_input?.id !== item.id) return;
    let response = e.tool_response;
    if (response && typeof response === "object" && !Array.isArray(response)) response = response.content;
    if (!Array.isArray(response) || response.length !== 1) return;
    const block = response[0];
    if (!block || block.type !== "text" || typeof block.text !== "string" || sha(block.text) !== item.digest) return;
    this.#inFlight = null;
    this.#rt.acknowledge(item.id);
  }
}

/** How much of the transcript's end is read for the last model; one turn's entries fit easily. */
const TAIL_BYTES = 512 * 1024;

/**
 * The first value pick returns for the transcript's main-conversation assistant entries, from the
 * last one back; pick returns undefined to go on. Subagents' entries (isSidechain) are skipped.
 * Null when there is none or the file cannot be read. Reads only the end of the file, which can
 * be tens of megabytes.
 */
function fromLastAssistant(transcriptPath, pick) {
  if (typeof transcriptPath !== "string" || !transcriptPath) return null;
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const lines = buf.toString("utf8").split("\n");
    // A cut first line is partial; skip it unless the whole file was read.
    for (let i = lines.length - 1; i >= (length < size ? 1 : 0); i--) {
      const line = lines[i];
      if (!line || !line.includes('"assistant"')) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (entry?.type !== "assistant" || entry.isSidechain === true) continue;
      const value = pick(entry);
      if (value !== undefined) return value;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The model of the last assistant entry that isn't one of Claude Code's own "<synthetic>" messages, or null. */
export function lastModel(transcriptPath) {
  return fromLastAssistant(transcriptPath, (entry) => {
    const model = entry.message?.model;
    return typeof model === "string" && model && model !== "<synthetic>" ? model : undefined;
  });
}

/**
 * When the account's usage limit resets (ms since the epoch), if the last assistant entry is
 * Claude Code's error for one. Null for anything else, such as an ordinary 429.
 */
export function limitReset(transcriptPath) {
  return fromLastAssistant(transcriptPath, (entry) => {
    const info = entry.quotaLimits ?? entry.apiErrorParams?.rate_limit_info;
    return entry.error === "rate_limit" && info?.status === "rejected" && Number.isFinite(info.resetsAt) ? info.resetsAt * 1000 : null;
  });
}
