// Newline-delimited JSON framing shared by every transport and by the binding runtime.
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export class FrameError extends Error {
}
/** Splits a byte stream into complete lines. Throws FrameError if one line exceeds the limit. */
export class LineSplitter {
    #chunks = [];
    #size = 0;
    push(chunk, onLine) {
        let start = 0;
        for (;;) {
            const nl = chunk.indexOf(0x0a, start);
            if (nl < 0)
                break;
            const part = chunk.subarray(start, nl);
            if (this.#size + part.length > MAX_FRAME_BYTES)
                throw new FrameError("frame exceeds 4 MiB");
            const line = this.#chunks.length ? Buffer.concat([...this.#chunks, part]).toString("utf8") : part.toString("utf8");
            this.#chunks = [];
            this.#size = 0;
            if (line.trim())
                onLine(line);
            start = nl + 1;
        }
        const rest = chunk.subarray(start);
        if (rest.length) {
            if (this.#size + rest.length > MAX_FRAME_BYTES)
                throw new FrameError("frame exceeds 4 MiB");
            this.#chunks.push(Buffer.from(rest));
            this.#size += rest.length;
        }
    }
}
export function encodeFrame(frame) {
    const line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES)
        throw new FrameError("frame exceeds 4 MiB");
    return line + "\n";
}
export function isObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
