// Replays every contracts/fixtures/*.jsonl against BindingClient. A fake binding plays the
// "binding" lines and checks each line the client sends against the next "client" line
// (requestIds are the client's own, so they are mapped rather than compared).
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BindingClient, BridgeRequestError } from "../src/client.js";
import { LineSplitter } from "../src/framing.js";
import type { UnknownEvent } from "../src/events.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(here, "../../../contracts/fixtures");
type Line = { from: "client" | "binding"; frame: Record<string, unknown> };

function load(name: string): Line[] {
  return readFileSync(path.join(fixturesDir, name), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Line);
}

const strip = ({ requestId: _r, ...rest }: Record<string, unknown>) => rest;

/** Fake binding: serves one connection, following the script strictly. */
function fakeBinding(script: Line[], socketPath: string) {
  const received: number[] = [];
  const errors: string[] = [];
  let i = 0;
  const idMap = new Map<string, string>();
  const server = net.createServer((sock) => {
    const flush = () => {
      while (i < script.length && script[i]!.from === "binding") {
        const frame = { ...script[i]!.frame };
        if (typeof frame.requestId === "string") frame.requestId = idMap.get(frame.requestId) ?? frame.requestId;
        sock.write(JSON.stringify(frame) + "\n");
        i++;
      }
    };
    const splitter = new LineSplitter();
    sock.on("data", (chunk) => splitter.push(chunk, (line) => {
      const got = JSON.parse(line) as Record<string, unknown>;
      const want = script[i];
      if (!want || want.from !== "client") { errors.push(`unexpected client frame ${line}`); return; }
      const expected = strip(want.frame);
      const actual = strip(got);
      // The client always asks hello with its own name and role; compare the op and major only.
      if (expected.op === "hello") {
        assert.equal(actual.op, "hello");
        assert.equal((actual.args as Record<string, unknown>).bridgeMajor, (expected.args as Record<string, unknown>).bridgeMajor);
      } else {
        try { assert.deepEqual(actual, expected); } catch (e) { errors.push(`line ${i + 1}: ${(e as Error).message}`); }
      }
      idMap.set(String(want.frame.requestId), String(got.requestId));
      received.push(i);
      i++;
      flush();
    }));
  });
  return new Promise<{ server: net.Server; received: number[]; errors: string[]; done: () => boolean }>((resolve) =>
    server.listen(socketPath, () => resolve({ server, received, errors, done: () => i >= script.length })));
}

for (const name of readdirSync(fixturesDir).filter((f) => f.endsWith(".jsonl")).sort()) {
  test(`client replays ${name}`, async () => {
    const script = load(name);
    const dir = mkdtempSync(path.join(os.tmpdir(), "hb-test-"));
    const socketPath = path.join(dir, "b.sock");
    const fake = await fakeBinding(script, socketPath);
    try {
      const hello = script[0]!.frame;
      const helloArgs = hello.args as { role: "owner" | "subscriber"; bridgeMajor: number; client: string };
      const helloReply = script[1]!.frame;
      if (helloReply.ok === false) {
        await assert.rejects(BindingClient.connect(socketPath, { client: helloArgs.client, role: helloArgs.role, bridgeMajor: helloArgs.bridgeMajor }),
          (e: unknown) => e instanceof BridgeRequestError && e.code === (helloReply.error as { code: string }).code);
        return;
      }
      const client = await BindingClient.connect(socketPath, { client: helloArgs.client, role: helloArgs.role, bridgeMajor: helloArgs.bridgeMajor });
      const events: UnknownEvent[] = [];
      client.onEvent((e) => events.push(e as UnknownEvent));
      // The fixture's generation may differ from hello (stale-generation case): use the frame's.
      for (let k = 2; k < script.length; k++) {
        const line = script[k]!;
        if (line.from !== "client" || fake.received.includes(k)) continue;
        const f = line.frame;
        const reply = script.find((l) => l.from === "binding" && l.frame.requestId === f.requestId)!.frame;
        const call = async () => {
          if (f.generation !== client.session.generation) {
            (client.session as { generation: number }).generation = f.generation as number;
          }
          switch (f.op) {
            case "snapshot": return client.snapshot();
            case "subscribe": return client.subscribe(f.args as { afterSeq?: number });
            case "deliver": return client.deliver(f.args as { content: string; idempotencyKey: string }, f.conversationId as string | undefined);
            case "deliveryStatus": return client.deliveryStatus((f.args as { deliveryId: string }).deliveryId);
            case "whoami": return client.whoami();
            default: throw new Error(`driver has no mapping for ${String(f.op)}`);
          }
        };
        if (reply.ok === false) {
          await assert.rejects(call(), (e: unknown) => e instanceof BridgeRequestError && e.code === (reply.error as { code: string }).code);
        } else {
          const result = await call();
          const { snapshot: _s, ...plain } = result as Record<string, unknown>;
          assert.deepEqual(plain, reply.result);
        }
      }
      // Let trailing events arrive.
      for (let t = 0; t < 50 && !fake.done(); t++) await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(fake.errors, []);
      assert.ok(fake.done(), "script not finished");
      const expectedEvents = script.filter((l) => l.from === "binding" && "event" in l.frame).map((l) => (l.frame.event as UnknownEvent).id);
      assert.deepEqual(events.map((e) => e.id), expectedEvents);
      client.close();
    } finally {
      fake.server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
