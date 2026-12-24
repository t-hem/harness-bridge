export declare const MAX_FRAME_BYTES: number;
export declare class FrameError extends Error {
}
/** Splits a byte stream into complete lines. Throws FrameError if one line exceeds the limit. */
export declare class LineSplitter {
    #private;
    push(chunk: Buffer, onLine: (line: string) => void): void;
}
export declare function encodeFrame(frame: unknown): string;
export declare function isObject(v: unknown): v is Record<string, unknown>;
