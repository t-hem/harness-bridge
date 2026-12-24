export const EVENT_TYPES = [
    "conversation.changed", "title.changed", "turn.started", "turn.completed", "turn.failed",
    "attention.requested", "attention.resolved", "ready.changed", "model.changed",
    "delivery.updated", "adapter.error", "session.ended",
];
export function isKnownEvent(e) {
    return EVENT_TYPES.includes(e.type);
}
