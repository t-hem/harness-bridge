export interface Transport {
    send(frame: unknown): void;
    close(): void;
    onLine(handler: (line: string) => void): void;
    onClose(handler: (error?: Error) => void): void;
}
export type Target = string | {
    url: string;
    headers?: Record<string, string>;
};
export declare function connectTransport(target: Target, timeoutMs?: number): Promise<Transport>;
