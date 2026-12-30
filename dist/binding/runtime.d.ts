import type { BridgeError, SessionRef, SnapshotResult } from "../generated/contract.js";
import type { EventDataMap } from "../events.js";
export declare const BRIDGE_VERSION = "1.0.0-rc.12";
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
export declare class BindingRuntime {
    #private;
    readonly session: SessionRef;
    readonly socketPath: string;
    readonly launchedBy: "caller" | "self";
    constructor(opts: RuntimeOptions);
    /** Environment to export into the harness so its hooks and MCP servers can find the binding. */
    get env(): Record<string, string>;
    start(): Promise<void>;
    setConversation(conversationId: string, reason: EventDataMap["conversation.changed"]["reason"]): void;
    setTitle(title: string | null, source: "native" | "generated"): void;
    setModel(model: string | null): void;
    setReady(ready: boolean): void;
    turnStarted(origin?: "user" | "delivery" | "unknown", deliveryId?: string): void;
    turnCompleted(): void;
    turnFailed(error: BridgeError): void;
    /** Idle without a turn event, e.g. at startup once the harness is ready for input. */
    setIdle(): void;
    attentionRequested(key: string, kind: "approval" | "question"): void;
    attentionResolved(key?: string): void;
    adapterError(error: BridgeError): void;
    /** The harness confirmed this delivery's exact content as a user turn. */
    acknowledge(deliveryId: string, conversationId?: string | null): void;
    /** The harness definitively rejected a dispatched delivery. */
    reject(deliveryId: string, error: BridgeError): void;
    /**
     * The context to add at a turn start ("turn") or a tool result ("action"), in key order.
     * Consumes nextTurn slots at a turn and nextAction slots at either point.
     */
    takeContext(point: "turn" | "action"): string | null;
    get conversationId(): string | null;
    /**
     * The harness may now accept a delivery it deferred (e.g. the operator cleared a draft).
     * Harmless when nothing is queued.
     */
    retryDeferred(): void;
    /**
     * Give subscribers a bounded chance to react to an event that was just emitted (typically the
     * conversation.changed that confirms a new conversation) before the harness reads context.
     * Resolves at once when no subscriber is attached, else at the first injectContext or after
     * timeoutMs. Use it only at a point where the harness waits for the adapter anyway.
     */
    awaitContext(timeoutMs?: number): Promise<void>;
    /** The harness process ended. Emits session.ended, settles the queue and closes the socket. */
    end(reason: "exit" | "signal" | "unknown", exitCode?: number | null, signal?: string | null): Promise<void>;
    snapshot(): SnapshotResult;
}
