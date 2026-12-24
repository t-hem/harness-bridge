import type { BridgeError } from "./generated/contract.js";
export declare class AdapterError extends Error {
    readonly error: BridgeError;
    constructor(error: BridgeError);
}
export declare function adapterError(code: BridgeError["code"], message: string, retryable?: boolean): AdapterError;
type Handler = (request: never) => unknown;
/**
 * Implements the `<entry> <op>` convention: dispatches argv[2] to a handler with the stdin request
 * and prints one Response. Unknown ops answer unsupported. Exit status is 0 whenever a Response
 * was printed, as the contract requires.
 */
export declare function runControl(handlers: Record<string, Handler>): Promise<void>;
/** Same convention for a check entry: no op argument, one CheckRequest on stdin. */
export declare function runCheckEntry(handler: (request: {
    executable: string;
    workdir: string;
    timeoutMs: number;
}) => unknown): Promise<void>;
export {};
