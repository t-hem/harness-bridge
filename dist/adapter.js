export class AdapterError extends Error {
    error;
    constructor(error) {
        super(error.message);
        this.error = error;
    }
}
export function adapterError(code, message, retryable = false) {
    return new AdapterError({ code, message, retryable });
}
async function readStdin() {
    const chunks = [];
    for await (const c of process.stdin)
        chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8").trim();
    return text ? JSON.parse(text) : {};
}
function respond(value) {
    process.stdout.write(JSON.stringify(value) + "\n");
}
/**
 * Implements the `<entry> <op>` convention: dispatches argv[2] to a handler with the stdin request
 * and prints one Response. Unknown ops answer unsupported. Exit status is 0 whenever a Response
 * was printed, as the contract requires.
 */
export async function runControl(handlers) {
    const op = process.argv[2] ?? "";
    try {
        const request = await readStdin();
        const handler = handlers[op];
        if (!handler)
            throw adapterError("unsupported", `Unknown control operation ${JSON.stringify(op)}`);
        respond({ ok: true, result: await handler(request) });
    }
    catch (e) {
        respond({ ok: false, error: e instanceof AdapterError ? e.error : { code: "adapter_error", message: e instanceof Error ? e.message : String(e), retryable: false } });
    }
}
/** Same convention for a check entry: no op argument, one CheckRequest on stdin. */
export async function runCheckEntry(handler) {
    try {
        const request = (await readStdin());
        respond({ ok: true, result: await handler(request) });
    }
    catch (e) {
        respond({ ok: false, error: e instanceof AdapterError ? e.error : { code: "adapter_error", message: e instanceof Error ? e.message : String(e), retryable: false } });
    }
}
