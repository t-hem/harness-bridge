// Runs adapter control operations and checks: `<entry> <op>`, one JSON request on stdin, one
// JSON response on stdout. The caller passes the environment it will spawn the harness with.
import { spawn } from "node:child_process";
import { closeSync, openSync, readSync } from "node:fs";
import { realpathSync } from "node:fs";
import path from "node:path";
import { BridgeRequestError } from "./client.js";
import { isObject } from "./framing.js";
import { check } from "./validate.js";
const DEFAULT_TIMEOUT = { probe: 15_000, prepareLaunch: 15_000, prepareResume: 15_000, cleanup: 10_000, describe: 10_000 };
const MAX_OUTPUT = 4 * 1024 * 1024;
function fail(code, message, retryable = false) {
    throw new BridgeRequestError({ code, message, retryable });
}
/** Whether `file` is a script run by `#!/usr/bin/env node` (or a direct node shebang). */
export function nodeScript(file) {
    let fd;
    try {
        fd = openSync(file, "r");
        const head = Buffer.alloc(64);
        const n = readSync(fd, head, 0, head.length, 0);
        return /^#!\s*(\/usr\/bin\/env\s+(-S\s+)?node|\S*\/node)(\s|$)/.test(head.toString("utf8", 0, n));
    }
    catch {
        return false;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/** Spawns `file args` with JSON on stdin and returns the parsed Response's result. */
export function runJson(file, args, request, opts, label) {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT[args[0] ?? ""] ?? 15_000;
    return new Promise((resolve, reject) => {
        // An adapter written in Node runs with this process's Node, not whichever `node` the harness
        // environment's PATH finds first (it may be older than the runtime supports).
        const [cmd, argv] = nodeScript(file) ? [process.execPath, [file, ...args]] : [file, args];
        const child = spawn(cmd, argv, { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
        const out = [];
        let size = 0;
        let stderr = "";
        let settled = false;
        const done = (fn) => { if (!settled) {
            settled = true;
            clearTimeout(timer);
            fn();
        } };
        const timer = setTimeout(() => {
            done(() => reject(new BridgeRequestError({ code: "timeout", message: `${label} timed out after ${timeoutMs} ms`, retryable: true })));
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        }, timeoutMs);
        child.stdout.on("data", (d) => {
            size += d.length;
            if (size > MAX_OUTPUT) {
                child.kill("SIGKILL");
                done(() => reject(new BridgeRequestError({ code: "adapter_error", message: `${label} wrote more than 4 MiB`, retryable: false })));
                return;
            }
            out.push(d);
        });
        child.stderr.on("data", (d) => { if (stderr.length < 8192)
            stderr += d.toString("utf8"); });
        child.on("error", (e) => done(() => reject(new BridgeRequestError({ code: "adapter_error", message: `${label} could not start: ${e.message}`, retryable: false }))));
        child.on("close", (code, signal) => done(() => {
            const text = Buffer.concat(out).toString("utf8").trim();
            let response;
            try {
                response = JSON.parse(text.split("\n").pop() ?? "");
            }
            catch {
                response = null;
            }
            const tail = stderr.trim().split("\n").slice(-3).join(" | ");
            if (code !== 0 || !isObject(response)) {
                reject(new BridgeRequestError({ code: "adapter_error", message: `${label} failed (exit ${code ?? signal})${tail ? ": " + tail : ""}`, retryable: false }));
                return;
            }
            const invalid = check("control.schema.json#/$defs/Response", response);
            if (invalid) {
                reject(new BridgeRequestError({ code: "adapter_error", message: `${label} returned an invalid response: ${invalid}`, retryable: false }));
                return;
            }
            if (response.ok === true)
                resolve(response.result);
            else
                reject(new BridgeRequestError(response.error));
        }));
        child.stdin.on("error", () => { });
        child.stdin.end(JSON.stringify(request));
    });
}
export async function describe(adapter, opts) {
    return (await runJson(adapter.entry, ["describe"], {}, { cwd: adapter.dir, ...opts }, `${adapter.manifest.id} describe`));
}
export async function probe(adapter, request, opts) {
    const result = await runJson(adapter.entry, ["probe"], request, { cwd: adapter.dir, ...opts }, `${adapter.manifest.id} probe`);
    const invalid = check("control.schema.json#/$defs/ProbeResult", result);
    if (invalid)
        fail("adapter_error", `${adapter.manifest.id} probe result: ${invalid}`);
    return result;
}
/**
 * Asks the adapter for a launch (or exact-resume) plan and verifies it before the caller spawns:
 * argv[0] must be the requested executable or a file inside the adapter directory.
 */
export async function prepare(adapter, request, opts) {
    const op = "conversationId" in request ? "prepareResume" : "prepareLaunch";
    const schema = op === "prepareResume" ? "ResumeRequest" : "LaunchRequest";
    const invalidRequest = check(`control.schema.json#/$defs/${schema}`, request);
    if (invalidRequest)
        fail("invalid_input", `${op} request: ${invalidRequest}`);
    const result = await runJson(adapter.entry, [op], request, { cwd: adapter.dir, ...opts }, `${adapter.manifest.id} ${op}`);
    const invalid = check("control.schema.json#/$defs/LaunchPlan", result);
    if (invalid)
        fail("adapter_error", `${adapter.manifest.id} ${op} plan: ${invalid}`);
    const plan = result;
    const program = plan.argv[0];
    let allowed = program === request.executable;
    if (!allowed && path.isAbsolute(program)) {
        try {
            const real = realpathSync(program);
            allowed = real.startsWith(adapter.dir + path.sep);
        }
        catch {
            allowed = false;
        }
    }
    if (!allowed)
        fail("adapter_error", `${adapter.manifest.id} ${op}: argv[0] ${program} is neither the harness executable nor inside the adapter`);
    for (const k of [...Object.keys(plan.env), ...(plan.unsetEnv ?? [])]) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
            fail("adapter_error", `${adapter.manifest.id} ${op}: invalid environment variable name ${JSON.stringify(k)}`);
    }
    const missing = (request.required ?? []).filter((c) => !plan.capabilities.includes(c));
    if (missing.length)
        fail("unsupported", `${adapter.manifest.id} cannot provide ${missing.join(", ")} for this launch`);
    return plan;
}
export async function cleanup(adapter, request, opts) {
    await runJson(adapter.entry, ["cleanup"], request, { cwd: adapter.dir, ...opts }, `${adapter.manifest.id} cleanup`);
}
export async function runCheck(adapter, checkId, request, opts) {
    const decl = adapter.manifest.checks.find((c) => c.id === checkId);
    if (!decl)
        fail("not_found", `${adapter.manifest.id} has no check ${checkId}`);
    const file = path.resolve(adapter.dir, decl.entry);
    const result = await runJson(file, [], request, { cwd: adapter.dir, ...opts, timeoutMs: (opts.timeoutMs ?? request.timeoutMs) + 5000 }, `${adapter.manifest.id} check ${checkId}`);
    const invalid = check("control.schema.json#/$defs/CheckResult", result);
    if (invalid)
        fail("adapter_error", `${adapter.manifest.id} check ${checkId} result: ${invalid}`);
    return result;
}
