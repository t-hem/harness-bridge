import type { BindingRecord } from "../generated/contract.js";
/** Without XDG_RUNTIME_DIR it is /tmp whatever TMPDIR says: every client must look in the same place. */
export declare function registryDir(env?: NodeJS.ProcessEnv): string;
/** Linux sun_path holds 108 bytes including the terminating NUL. */
export declare const MAX_SOCKET_PATH = 107;
/**
 * A short private directory for sockets whose natural path would not fit sun_path (a long
 * XDG_RUNTIME_DIR). Refuses a pre-existing directory that is not ours, a symlink, or open to others.
 */
export declare function shortSocketDir(): string;
export declare function ensureRegistryDir(dir?: string): string;
export declare function alive(pid: number): boolean;
export declare function writeRecord(record: BindingRecord, dir?: string): string;
export declare function removeRecord(sessionId: string, dir?: string): void;
/** Live records only: a record whose binding process is gone is stale and ignored. */
export declare function listRecords(dir?: string): BindingRecord[];
/** The live binding already serving this harness process, if any (the one-binding-per-harness rule). */
export declare function findBindingForHarness(harnessPid: number, dir?: string): BindingRecord | null;
