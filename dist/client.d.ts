import { type Target } from "./transport.js";
import type { BridgeError, DeliverArgs, HelloResult, InjectContextArgs, Receipt, SessionRef, SnapshotResult, SubscribeArgs, SubscribeResult, WhoamiResult } from "./generated/contract.js";
import type { TypedEvent, UnknownEvent } from "./events.js";
export declare const BRIDGE_MAJOR = 1;
export declare class BridgeRequestError extends Error {
    readonly code: BridgeError["code"];
    readonly retryable: boolean;
    readonly diagnosticRef: string | undefined;
    constructor(error: BridgeError);
}
export declare class BridgeConnectionError extends Error {
}
export interface ConnectOptions {
    client: string;
    role: "owner" | "subscriber";
    timeoutMs?: number;
    /** Only for tests of version refusal. */
    bridgeMajor?: number;
}
type EventHandler = (event: TypedEvent | UnknownEvent) => void;
type ResyncHandler = (snapshot: SnapshotResult) => void;
export declare class BindingClient {
    #private;
    readonly hello: HelloResult;
    readonly session: SessionRef;
    private constructor();
    /** Connects and completes hello. Rejects with BridgeRequestError if the binding refuses. */
    static connect(target: Target, options: ConnectOptions): Promise<BindingClient>;
    get capabilities(): readonly string[];
    get lastSeq(): number | null;
    has(capability: string): boolean;
    onEvent(handler: EventHandler): void;
    /** Called after the client had to take a snapshot because it missed events. */
    onResync(handler: ResyncHandler): void;
    onClose(handler: (error?: Error) => void): void;
    /**
     * apply runs synchronously when the response is read, before any frame after it, so state such as
     * the subscription's starting seq is in place before following events are judged.
     */
    request(op: string, args: Record<string, unknown>, opts?: {
        conversationId?: string;
        timeoutMs?: number;
        apply?: (result: Record<string, unknown>) => void;
    }): Promise<Record<string, unknown>>;
    snapshot(): Promise<SnapshotResult>;
    /**
     * Starts the event stream. With afterSeq, missed events are replayed if the binding still has
     * them; otherwise the client takes a snapshot, reports it through onResync and returns it.
     */
    subscribe(args?: SubscribeArgs): Promise<SubscribeResult & {
        snapshot?: SnapshotResult;
    }>;
    unsubscribe(): Promise<void>;
    deliver(args: DeliverArgs, conversationId?: string): Promise<Receipt>;
    deliveryStatus(deliveryId: string): Promise<Receipt>;
    injectContext(args: InjectContextArgs): Promise<void>;
    whoami(): Promise<WhoamiResult>;
    /** Owner only. Forwards terminal input the adapter needs to see (never broadcast to others). */
    observeInput(data: Buffer): Promise<void>;
    close(): void;
}
export {};
