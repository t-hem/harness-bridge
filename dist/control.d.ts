import type { CheckRequest, CheckResult, CleanupRequest, DescribeResult, LaunchPlan, LaunchRequest, ProbeRequest, ProbeResult, ResumeRequest } from "./generated/contract.js";
import type { InstalledAdapter } from "./discovery.js";
export interface RunOptions {
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
    /** Working directory for the entry process. Defaults to the adapter directory. */
    cwd?: string;
}
/** Whether `file` is a script run by `#!/usr/bin/env node` (or a direct node shebang). */
export declare function nodeScript(file: string): boolean;
/** Spawns `file args` with JSON on stdin and returns the parsed Response's result. */
export declare function runJson(file: string, args: string[], request: unknown, opts: RunOptions, label: string): Promise<Record<string, unknown>>;
export declare function describe(adapter: InstalledAdapter, opts: RunOptions): Promise<DescribeResult>;
export declare function probe(adapter: InstalledAdapter, request: ProbeRequest, opts: RunOptions): Promise<ProbeResult>;
/**
 * Asks the adapter for a launch (or exact-resume) plan and verifies it before the caller spawns:
 * argv[0] must be the requested executable or a file inside the adapter directory.
 */
export declare function prepare(adapter: InstalledAdapter, request: LaunchRequest | ResumeRequest, opts: RunOptions): Promise<LaunchPlan>;
export declare function cleanup(adapter: InstalledAdapter, request: CleanupRequest, opts: RunOptions): Promise<void>;
export declare function runCheck(adapter: InstalledAdapter, checkId: string, request: CheckRequest, opts: RunOptions): Promise<CheckResult>;
