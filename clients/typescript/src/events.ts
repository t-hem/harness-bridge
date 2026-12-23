// Typed view of binding events. The schema expresses per-type data with if/then, which the type
// generator cannot turn into a discriminated union, so the union is written out here. The test
// suite validates an example of every member against binding.schema.json.
import type { Attention, BridgeError, Receipt, SessionRef } from "./generated/contract.js";

export interface EventDataMap {
  "conversation.changed": { conversationId: string; previousConversationId: string | null; reason: "start" | "resume" | "clear" | "fork" | "switch" };
  "title.changed": { title: string | null; source: "native" | "generated" };
  "turn.started": { origin?: "user" | "delivery" | "unknown"; deliveryId?: string };
  "turn.completed": Record<string, never>;
  "turn.failed": { error: BridgeError };
  "attention.requested": Attention;
  "attention.resolved": { key: string };
  "ready.changed": { ready: boolean };
  "model.changed": { model: string | null };
  "delivery.updated": Receipt;
  "adapter.error": { error: BridgeError };
  "session.ended": { reason: "exit" | "signal" | "unknown"; exitCode?: number | null; signal?: string | null; hadActivity: boolean };
}

export type EventType = keyof EventDataMap;

export type TypedEvent<T extends EventType = EventType> = {
  [K in T]: { id: string; seq: number; type: K; session: SessionRef; conversationId: string | null; at: string; data: EventDataMap[K] };
}[T];

/** An event whose type this client version does not know. Consumers must ignore or log it. */
export interface UnknownEvent { id: string; seq: number; type: string; session: SessionRef; conversationId: string | null; at: string; data: Record<string, unknown> }

export const EVENT_TYPES: readonly EventType[] = [
  "conversation.changed", "title.changed", "turn.started", "turn.completed", "turn.failed",
  "attention.requested", "attention.resolved", "ready.changed", "model.changed",
  "delivery.updated", "adapter.error", "session.ended",
];

export function isKnownEvent(e: TypedEvent | UnknownEvent): e is TypedEvent {
  return (EVENT_TYPES as readonly string[]).includes(e.type);
}
