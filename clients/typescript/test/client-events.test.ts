import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { BindingClient } from "../src/client.js";
import { EVENT_TYPES, type EventDataMap, type EventType, type UnknownEvent } from "../src/events.js";
import { LineSplitter } from "../src/framing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schemasDir = path.resolve(here, "../../../contracts/schemas");
const session = { id: "s1", generation: 1 };
const ev = (seq: number, type = "turn.started", data: Record<string, unknown> = {}) =>
  ({ event: { id: "e" + seq, seq, type, session, conversationId: "c1", at: "2026-12-23T00:00:00Z", data } });

test("a sequence hole makes the client snapshot and drop what the snapshot covers", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hb-test-"));
  const sock = path.join(dir, "b.sock");
  let snapshots = 0;
  const server = net.createServer((c) => {
    const split = new LineSplitter();
    c.on("data", (d) => split.push(d, (line) => {
      const f = JSON.parse(line) as { requestId: string; op: string };
      const reply = (result: unknown) => c.write(JSON.stringify({ requestId: f.requestId, ok: true, result }) + "\n");
      if (f.op === "hello") reply({ adapterId: "x", adapterRevision: 1, bridgeVersion: "1.0.0", session, capabilities: [] });
      if (f.op === "subscribe") {
        reply({ seq: 1, gap: false });
        // 2 arrives, 3 and 4 are lost, 5 arrives: a hole.
        c.write(JSON.stringify(ev(2)) + "\n" + JSON.stringify(ev(5)) + "\n");
      }
      if (f.op === "snapshot") {
        snapshots++;
        // Snapshot reflects up to seq 5; 6 is sent while the snapshot reply is in flight.
        c.write(JSON.stringify(ev(6, "turn.completed")) + "\n");
        reply({ seq: 5, conversationId: "c1", title: null, ready: true, turn: "busy", attention: [], cwd: null });
        c.write(JSON.stringify(ev(5)) + "\n" + JSON.stringify(ev(7, "turn.started")) + "\n");
      }
    }));
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    const client = await BindingClient.connect(sock, { client: "t", role: "subscriber" });
    const seen: number[] = [];
    let resynced = 0;
    client.onEvent((e) => seen.push((e as UnknownEvent).seq));
    client.onResync(() => resynced++);
    await client.subscribe();
    for (let i = 0; i < 50 && seen.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(snapshots, 1);
    assert.equal(resynced, 1);
    assert.deepEqual(seen, [2, 6, 7]);
    assert.equal(client.lastSeq, 7);
    client.close();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every typed event example validates against binding.schema.json", () => {
  const ajv = new Ajv2020.default({ strict: false });
  addFormats.default(ajv);
  for (const f of readdirSync(schemasDir)) ajv.addSchema(JSON.parse(readFileSync(path.join(schemasDir, f), "utf8")));
  const validate = ajv.getSchema("binding.schema.json")!;
  const err = { code: "adapter_error", message: "x", retryable: false };
  const examples: { [K in EventType]: EventDataMap[K] } = {
    "conversation.changed": { conversationId: "b", previousConversationId: "a", reason: "resume" },
    "title.changed": { title: "T", source: "native" },
    "turn.started": { origin: "delivery", deliveryId: "d1" },
    "turn.completed": {},
    "turn.failed": { error: err as EventDataMap["turn.failed"]["error"] },
    "attention.requested": { key: "main", kind: "question", since: "2026-12-23T00:00:00Z" },
    "attention.resolved": { key: "main" },
    "ready.changed": { ready: false },
    "model.changed": { model: "m" },
    "delivery.updated": { deliveryId: "d1", state: "delivered", conversationId: "c1" },
    "adapter.error": { error: err as EventDataMap["adapter.error"]["error"] },
    "session.ended": { reason: "exit", exitCode: 0, signal: null, hadActivity: true },
  };
  assert.deepEqual(Object.keys(examples).sort(), [...EVENT_TYPES].sort());
  for (const [type, data] of Object.entries(examples)) {
    assert.ok(validate(ev(1, type, data as Record<string, unknown>)), `${type}: ${JSON.stringify(validate.errors)}`);
  }
  // And the schema really does check per-type data.
  assert.equal(validate(ev(1, "session.ended", { reason: "exit" })), false);
});

test("events in the same read as the subscribe result are judged against afterSeq", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hb-test-"));
  const sock = path.join(dir, "b.sock");
  const server = net.createServer((c) => {
    const split = new LineSplitter();
    c.on("data", (d) => split.push(d, (line) => {
      const f = JSON.parse(line) as { requestId: string; op: string };
      const reply = (result: unknown) => JSON.stringify({ requestId: f.requestId, ok: true, result }) + "\n";
      if (f.op === "hello") c.write(reply({ adapterId: "x", adapterRevision: 1, bridgeVersion: "1.0.0", session, capabilities: [] }));
      // One write: the result, a replayed event the client already had (4), then new ones.
      if (f.op === "subscribe") c.write(reply({ seq: 6, gap: false }) + JSON.stringify(ev(4)) + "\n" + JSON.stringify(ev(5)) + "\n" + JSON.stringify(ev(6)) + "\n");
    }));
  });
  await new Promise<void>((r) => server.listen(sock, r));
  try {
    const client = await BindingClient.connect(sock, { client: "t", role: "subscriber" });
    const seen: number[] = [];
    client.onEvent((e) => seen.push((e as UnknownEvent).seq));
    await client.subscribe({ afterSeq: 4 });
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(seen, [5, 6]);
    client.close();
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
