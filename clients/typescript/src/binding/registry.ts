// The per-user registry of live bindings (contracts/README.md, "Discovery").
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import path from "node:path";
import type { BindingRecord } from "../generated/contract.js";
import { isObject } from "../framing.js";

/** Without XDG_RUNTIME_DIR it is /tmp whatever TMPDIR says: every client must look in the same place. */
export function registryDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_RUNTIME_DIR;
  return base ? path.join(base, "harness-bridge") : path.join("/tmp", `harness-bridge-${process.getuid?.() ?? "user"}`);
}

/** Linux sun_path holds 108 bytes including the terminating NUL. */
export const MAX_SOCKET_PATH = 107;

/**
 * A short private directory for sockets whose natural path would not fit sun_path (a long
 * XDG_RUNTIME_DIR). Refuses a pre-existing directory that is not ours, a symlink, or open to others.
 */
export function shortSocketDir(): string {
  const dir = path.join("/tmp", `hb-${process.getuid?.() ?? "user"}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory owned by this user`);
  }
  return dir;
}

export function ensureRegistryDir(dir = registryDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function writeRecord(record: BindingRecord, dir = registryDir()): string {
  ensureRegistryDir(dir);
  const file = path.join(dir, `${record.session.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

export function removeRecord(sessionId: string, dir = registryDir()): void {
  rmSync(path.join(dir, `${sessionId}.json`), { force: true });
}

/** Live records only: a record whose binding process is gone is stale and ignored. */
export function listRecords(dir = registryDir()): BindingRecord[] {
  if (!existsSync(dir)) return [];
  const out: BindingRecord[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    try {
      const r: unknown = JSON.parse(readFileSync(path.join(dir, f), "utf8"));
      if (!isObject(r) || !isObject(r.session) || typeof r.socket !== "string" || typeof r.harnessPid !== "number") continue;
      const rec = r as unknown as BindingRecord;
      if (!alive(rec.bindingPid ?? rec.harnessPid)) continue;
      out.push(rec);
    } catch { /* partially written or foreign file */ }
  }
  return out;
}

/** The live binding already serving this harness process, if any (the one-binding-per-harness rule). */
export function findBindingForHarness(harnessPid: number, dir = registryDir()): BindingRecord | null {
  return listRecords(dir).find((r) => r.harnessPid === harnessPid) ?? null;
}
