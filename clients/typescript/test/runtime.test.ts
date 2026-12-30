// BindingRuntime driven through BindingClient: the behaviours the fixtures describe, end to end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { BindingRuntime, type Dispatch } from "../src/binding/runtime.js";
import { listRecords, findBindingForHarness, registryDir } from "../src/binding/registry.js";
import { BindingClient, BridgeRequestError } from "../src/client.js";
import type { UnknownEvent } from "../src/events.js";

interface Harness { runtime: BindingRuntime; dispatched: Dispatch[]; dir: string; reg: string; next: "dispatched" | "deferred" }

async function setup(caps = ["launch", "observe", "deliver", "injectContext", "injectContext.nextAction"], session = { id: "s4", generation: 3 }): Promise<Harness> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hb-rt-"));
  const reg = path.join(dir, "registry");
  const h = { dispatched: [] as Dispatch[], dir, reg, next: "dispatched" as "dispatched" | "deferred" } as Harness;
  h.runtime = new BindingRuntime({
    adapterId: "sample", adapterRevision: 1, capabilities: caps, harnessPid: process.pid, session,
    socketPath: path.join(dir, "b.sock"), registryDir: reg, cwd: "/work/repo", ackTimeoutMs: 200,
    driver: { dispatch: async (d) => { h.dispatched.push(d); return h.next; } },
  });
  await h.runtime.start();
  return h;
}
const connect = (h: Harness, role: "owner" | "subscriber" = "subscriber") => BindingClient.connect(h.runtime.socketPath, { client: "t", role });
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const code = (c: string) => (e: unknown) => e instanceof BridgeRequestError && e.code === c;

test("hello, roles and generation checks", async () => {
  const h = await setup();
  try {
    const owner = await connect(h, "owner");
    assert.deepEqual(owner.session, { id: "s4", generation: 3 });
    await assert.rejects(connect(h, "owner"), code("busy"));
    await assert.rejects(BindingClient.connect(h.runtime.socketPath, { client: "t", role: "subscriber", bridgeMajor: 2 }), code("unsupported"));
    const sub = await connect(h);
    await assert.rejects(sub.observeInput(Buffer.from("x")), code("forbidden"));
    (sub.session as { generation: number }).generation = 2;
    await assert.rejects(sub.snapshot(), code("wrong_generation"));
    owner.close();
    await settle();
    (await connect(h, "owner")).close();
    assert.equal(listRecords(h.reg).length, 1);
    assert.equal(findBindingForHarness(process.pid, h.reg)?.session.id, "s4");
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
  assert.equal(listRecords(h.reg).length, 0);
});

test("delivery waits for ready+idle, is idempotent, conflicts, and is acknowledged", async () => {
  const h = await setup();
  try {
    h.runtime.setConversation("thread-1234", "start");
    const c = await connect(h);
    const events: UnknownEvent[] = [];
    c.onEvent((e) => events.push(e as UnknownEvent));
    await c.subscribe();
    const r1 = await c.deliver({ content: "Review the failing test", idempotencyKey: "review-17", mode: "immediate" }, "thread-1234");
    assert.equal(r1.state, "queued");
    assert.deepEqual(await c.deliver({ content: "Review the failing test", idempotencyKey: "review-17", mode: "immediate" }, "thread-1234"), r1);
    await assert.rejects(c.deliver({ content: "Other", idempotencyKey: "review-17", mode: "immediate" }, "thread-1234"), code("conflict"));
    await settle();
    assert.equal(h.dispatched.length, 0, "not ready yet");
    h.runtime.setReady(true);
    h.runtime.setIdle();
    await settle();
    assert.equal(h.dispatched.length, 1);
    assert.equal((await c.deliveryStatus(r1.deliveryId)).state, "uncertain");
    h.runtime.turnStarted("delivery", r1.deliveryId);
    h.runtime.acknowledge(r1.deliveryId);
    h.runtime.turnCompleted();
    await settle();
    assert.equal((await c.deliveryStatus(r1.deliveryId)).state, "delivered");
    assert.deepEqual(events.filter((e) => e.type === "delivery.updated").map((e) => e.data.state), ["uncertain", "delivered"]);
    const started = events.find((e) => e.type === "turn.started")!;
    assert.deepEqual(started.data, { origin: "delivery", deliveryId: r1.deliveryId });
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("immediate goes before active; deferred goes back in the queue", async () => {
  const h = await setup();
  try {
    const c = await connect(h);
    await c.deliver({ content: "a1", idempotencyKey: "a1" });
    await c.deliver({ content: "i1", idempotencyKey: "i1", mode: "immediate" });
    h.next = "deferred";
    h.runtime.setReady(true);
    h.runtime.setIdle();
    await settle();
    assert.deepEqual(h.dispatched.map((d) => d.content), ["i1"]);
    h.next = "dispatched";
    h.runtime.turnCompleted(); // any later state change retries
    await settle();
    assert.deepEqual(h.dispatched.map((d) => d.content), ["i1", "i1"]);
    h.runtime.turnCompleted();
    await settle();
    assert.deepEqual(h.dispatched.map((d) => d.content), ["i1", "i1", "a1"]);
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("retryDeferred retries a deferred delivery without any state change", async () => {
  const h = await setup();
  try {
    const c = await connect(h);
    h.next = "deferred";
    h.runtime.setReady(true);
    h.runtime.setIdle();
    await c.deliver({ content: "d1", idempotencyKey: "d1" });
    await settle();
    assert.equal(h.dispatched.length, 1);
    h.next = "dispatched";
    h.runtime.retryDeferred();
    await settle();
    assert.deepEqual(h.dispatched.map((d) => d.content), ["d1", "d1"]);
    h.runtime.retryDeferred(); // nothing queued: no third dispatch
    await settle();
    assert.equal(h.dispatched.length, 2);
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("awaitContext: immediate without subscribers, wakes on injectContext, else times out", async () => {
  const h = await setup();
  try {
    let t = Date.now();
    await h.runtime.awaitContext(1000);
    assert.ok(Date.now() - t < 100, "no subscriber: no wait");
    const c = await connect(h);
    await c.subscribe();
    t = Date.now();
    const waiting = h.runtime.awaitContext(2000);
    setTimeout(() => void c.injectContext({ key: "k", content: "x", scope: "nextTurn" }), 50);
    await waiting;
    assert.ok(Date.now() - t < 1000, "woken by injectContext");
    t = Date.now();
    await h.runtime.awaitContext(120);
    assert.ok(Date.now() - t >= 100, "times out");
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("a conversation switch fails deliveries that named the old one", async () => {
  const h = await setup();
  try {
    h.runtime.setConversation("thread-A", "start");
    const c = await connect(h);
    const forA = await c.deliver({ content: "For A", idempotencyKey: "a-1" }, "thread-A");
    const forAny = await c.deliver({ content: "Any", idempotencyKey: "any-1" });
    h.runtime.setConversation("thread-B", "resume");
    assert.equal((await c.deliveryStatus(forA.deliveryId)).state, "failed");
    assert.equal((await c.deliveryStatus(forA.deliveryId)).reason?.code, "wrong_conversation");
    assert.equal((await c.deliveryStatus(forAny.deliveryId)).state, "queued");
    await assert.rejects(c.deliver({ content: "Late", idempotencyKey: "a-2" }, "thread-A"), code("wrong_conversation"));
    h.runtime.setReady(true);
    h.runtime.setIdle();
    await settle();
    assert.deepEqual(h.dispatched.map((d) => d.content), ["Any"]);
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("resubscribe replays buffered events; an unknown position is a gap", async () => {
  const h = await setup();
  try {
    h.runtime.setConversation("c1", "start");
    h.runtime.turnStarted("user");
    h.runtime.turnCompleted();
    const c = await connect(h);
    const seen: number[] = [];
    c.onEvent((e) => seen.push((e as UnknownEvent).seq));
    const r = await c.subscribe({ afterSeq: 1 });
    assert.equal(r.gap, false);
    await settle();
    assert.deepEqual(seen, [2, 3]);
    const c2 = await connect(h);
    const r2 = await c2.subscribe({ afterSeq: 99 });
    assert.equal(r2.gap, true);
    assert.equal(r2.snapshot?.seq, 3);
    assert.equal(r2.snapshot?.cwd, "/work/repo");
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
});

test("context slots: nextAction at either point, nextTurn at a turn, everyTurn until cleared", async () => {
  const h = await setup();
  try {
    const c = await connect(h);
    await c.injectContext({ key: "relay.identity", content: "You are agent X", scope: "everyTurn" });
    await c.injectContext({ key: "relay.inbox", content: "1 unread", scope: "nextAction" });
    await c.injectContext({ key: "z.note", content: "once", scope: "nextTurn" });
    assert.equal(h.runtime.takeContext("action"), "1 unread");
    assert.equal(h.runtime.takeContext("action"), null);
    assert.equal(h.runtime.takeContext("turn"), "You are agent X\n\nonce");
    assert.equal(h.runtime.takeContext("turn"), "You are agent X");
    await c.injectContext({ key: "relay.identity", content: null, scope: "everyTurn" });
    assert.equal(h.runtime.takeContext("turn"), null);
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
  const h2 = await setup(["deliver", "injectContext"]);
  try {
    const c = await connect(h2);
    await assert.rejects(c.injectContext({ key: "k", content: "x", scope: "nextAction" }), code("unsupported"));
  } finally { await h2.runtime.end("exit", 0); rmSync(h2.dir, { recursive: true, force: true }); }
});

test("session end fails queued deliveries, reports activity, removes record and socket", async () => {
  const h = await setup();
  const c = await connect(h);
  const events: UnknownEvent[] = [];
  c.onEvent((e) => events.push(e as UnknownEvent));
  await c.subscribe();
  const r = await c.deliver({ content: "never", idempotencyKey: "n" });
  await h.runtime.end("signal", null, "SIGTERM");
  await settle();
  const ended = events.find((e) => e.type === "session.ended")!;
  assert.deepEqual(ended.data, { reason: "signal", exitCode: null, signal: "SIGTERM", hadActivity: false });
  const upd = events.find((e) => e.type === "delivery.updated" && e.data.deliveryId === r.deliveryId)!;
  assert.equal(upd.data.state, "failed");
  assert.equal(existsSync(h.runtime.socketPath), false);
  assert.equal(listRecords(h.reg).length, 0);
  rmSync(h.dir, { recursive: true, force: true });
});

const ssPath = spawnSync("sh", ["-c", "command -v ss"], { encoding: "utf8" }).stdout.trim();

test("whoami answers when the socket table is larger than Node's default output limit", { skip: !ssPath && "ss is not installed" }, async () => {
  const bin = mkdtempSync(path.join(os.tmpdir(), "hb-ss-"));
  writeFileSync(path.join(bin, "ss"), `#!/bin/sh\nhead -c 3000000 /dev/zero | tr '\\0' '\\n'\nexec ${ssPath} "$@"\n`, { mode: 0o755 });
  const before = process.env.PATH;
  const h = await setup();
  try {
    process.env.PATH = `${bin}:${before}`;
    const c = await connect(h);
    assert.equal((await c.whoami()).harnessPid, process.pid);
    writeFileSync(path.join(bin, "ss"), "#!/bin/sh\nexit 3\n");
    await assert.rejects(c.whoami(), (e: unknown) => code("forbidden")(e) && /ss failed: exit status 3/.test((e as Error).message));
    c.close();
  } finally {
    process.env.PATH = before;
    await h.runtime.end("exit", 0);
    for (const d of [bin, h.dir]) rmSync(d, { recursive: true, force: true });
  }
});

test("whoami answers a process inside the harness tree and refuses others", async () => {
  // harnessPid is this test process, so a child we spawn is a descendant.
  const h = await setup();
  try {
    const script = `import("${path.resolve("src/client.ts").replace(/\\/g, "/")}").then(async ({BindingClient}) => {
      const c = await BindingClient.connect(process.argv[1], {client:"child", role:"subscriber"});
      try { console.log(JSON.stringify(await c.whoami())); } catch (e) { console.log(JSON.stringify({code: e.code})); }
      c.close();
    });`;
    const out = await new Promise<string>((resolve) => {
      const p = spawn(process.execPath, ["--import", "tsx", "-e", script, h.runtime.socketPath], { stdio: ["ignore", "pipe", "inherit"] });
      let s = ""; p.stdout.on("data", (d) => (s += d)); p.on("close", () => resolve(s.trim()));
    });
    const answer = JSON.parse(out) as { session?: { id: string }; harnessPid?: number; code?: string };
    if (!ssPath) {
      assert.equal(answer.code, "forbidden");
      // Without ss the check must fail closed, never open.
      console.log("whoami peer check unavailable here; verified it fails closed");
    } else {
      assert.equal(answer.session?.id, "s4");
      assert.equal(answer.harnessPid, process.pid);
    }
  } finally { await h.runtime.end("exit", 0); rmSync(h.dir, { recursive: true, force: true }); }
  // A harness process that is not an ancestor of the caller: refused.
  const sleeper = spawn("sleep", ["30"], { stdio: "ignore" });
  const other = mkdtempSync(path.join(os.tmpdir(), "hb-rt-"));
  const rt = new BindingRuntime({ adapterId: "sample", adapterRevision: 1, capabilities: [], harnessPid: sleeper.pid!, session: { id: "s5", generation: 0 },
    socketPath: path.join(other, "b.sock"), registryDir: path.join(other, "reg"), driver: { dispatch: async () => "dispatched" } });
  await rt.start();
  try {
    const c = await BindingClient.connect(rt.socketPath, { client: "t", role: "subscriber" });
    await assert.rejects(c.whoami(), code("forbidden"));
    c.close();
  } finally { await rt.end("exit", 0); sleeper.kill("SIGTERM"); rmSync(other, { recursive: true, force: true }); }
});

test("socket paths: a long self-hosted path falls back to a short private dir; a long given path is refused", async () => {
  const long = path.join(mkdtempSync(path.join(os.tmpdir(), "hb-long-")), "x".repeat(90));
  const driver = { dispatch: async () => "deferred" as const };
  const self = new BindingRuntime({ adapterId: "t", adapterRevision: 1, capabilities: [], harnessPid: process.pid, registryDir: long, driver });
  assert.ok(Buffer.byteLength(self.socketPath) <= 107);
  assert.ok(self.socketPath.startsWith(`/tmp/hb-${process.getuid!()}/`));
  await self.start();
  assert.equal(listRecords(long)[0]!.socket, self.socketPath);
  await self.end("exit", 0);
  const given = new BindingRuntime({ adapterId: "t", adapterRevision: 1, capabilities: [], harnessPid: process.pid, registryDir: long, driver,
    session: { id: "s", generation: 1 }, socketPath: path.join(long, "b.sock") });
  await assert.rejects(given.start(), /longer than 107/);
  rmSync(path.dirname(long), { recursive: true, force: true });
});

test("the registry folder without XDG_RUNTIME_DIR ignores TMPDIR, as the contract says", () => {
  const before = process.env.TMPDIR;
  process.env.TMPDIR = "/somewhere/else";
  try {
    assert.equal(registryDir({ TMPDIR: "/somewhere/else" }), `/tmp/harness-bridge-${process.getuid?.() ?? "user"}`);
    assert.equal(registryDir({ XDG_RUNTIME_DIR: "/run/user/1" }), "/run/user/1/harness-bridge");
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
  }
});
