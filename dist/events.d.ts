import type { Attention, BridgeError, Receipt, SessionRef } from "./generated/contract.js";
export interface EventDataMap {
    "conversation.changed": {
        conversationId: string;
        previousConversationId: string | null;
        reason: "start" | "resume" | "clear" | "fork" | "switch";
    };
    "title.changed": {
        title: string | null;
        source: "native" | "generated";
    };
    "turn.started": {
        origin?: "user" | "delivery" | "unknown";
        deliveryId?: string;
    };
    "turn.completed": Record<string, never>;
    "turn.failed": {
        error: BridgeError;
    };
    "attention.requested": Attention;
    "attention.resolved": {
        key: string;
    };
    "ready.changed": {
        ready: boolean;
    };
    "model.changed": {
        model: string | null;
    };
    "delivery.updated": Receipt;
    "adapter.error": {
        error: BridgeError;
    };
    "session.ended": {
        reason: "exit" | "signal" | "unknown";
        exitCode?: number | null;
        signal?: string | null;
        hadActivity: boolean;
    };
}
export type EventType = keyof EventDataMap;
export type TypedEvent<T extends EventType = EventType> = {
    [K in T]: {
        id: string;
        seq: number;
        type: K;
        session: SessionRef;
        conversationId: string | null;
        at: string;
        data: EventDataMap[K];
    };
}[T];
/** An event whose type this client version does not know. Consumers must ignore or log it. */
export interface UnknownEvent {
    id: string;
    seq: number;
    type: string;
    session: SessionRef;
    conversationId: string | null;
    at: string;
    data: Record<string, unknown>;
}
export declare const EVENT_TYPES: readonly EventType[];
export declare function isKnownEvent(e: TypedEvent | UnknownEvent): e is TypedEvent;
