import http from "node:http";
import type { BindingClient } from "./client.js";
export declare const sleep: (ms: number) => Promise<void>;
export interface FakeModel {
    server: http.Server;
    /** Request bodies received on /v1/messages, in order. */
    seen: string[];
    origin: string;
}
/**
 * Answers every Messages request with "ok". If the request carries a wake-up line naming a
 * `mcp__*__receive_message` tool (Claude Code's delivery path) and no tool result yet, it calls
 * that tool instead.
 */
export declare function fakeAnthropic(): Promise<FakeModel>;
export interface PrivateTmux {
    /** Start argv in a fresh pane with exactly env (nothing inherited). Returns the pane's session id. */
    start(env: Record<string, string>, argv: string[]): number;
    screen(): string;
    /** Kill the server and wait for every process of the pane's session to exit. */
    stop(): Promise<void>;
}
export declare function privateTmux(workdir: string): PrivateTmux;
/**
 * Answers OpenAI-style requests with "ok": the Responses API (Codex) and Chat Completions
 * (Mistral Vibe and other OpenAI-compatible clients), streamed or not. Model listings get one
 * model named "cheap". Records request bodies like fakeAnthropic.
 */
export declare function fakeOpenAI(): Promise<FakeModel>;
/** Wait until something answers connect(), e.g. a binding socket. */
export declare function waitFor<T>(connect: () => Promise<T>, deadline: number, intervalMs?: number): Promise<T | null>;
/** Deliver one marked message and wait for both pieces of evidence: the receipt and the model request. */
export declare function deliverAndWait(client: BindingClient, model: FakeModel, deadline: number): Promise<{
    ok: boolean;
    detail: string;
}>;
