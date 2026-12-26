export type Request = {
    [k: string]: unknown | undefined;
};
export type BindingResponse = {
    requestId: string;
    ok: true;
    result: {};
} | {
    requestId: string;
    ok: false;
    error: BridgeError;
};
/**
 * unsupported: the adapter cannot do this at all. unverified: it could, but the installed harness version has no passing check. wrong_conversation / wrong_generation: the target changed. busy: try later. timeout: no result before the deadline, and the operation may not have started. unknown_outcome: it may have taken effect, so reconcile before retrying. conflict: same idempotency key, different payload. forbidden: the role or scope does not allow it.
 */
export type ErrorCode = "unsupported" | "unverified" | "invalid_input" | "wrong_conversation" | "wrong_generation" | "busy" | "timeout" | "unknown_outcome" | "conflict" | "not_found" | "forbidden" | "adapter_error";
/**
 * Feature an adapter may support. Consumers must ignore names they do not know, so a minor release can add one.
 */
export type Capability = string;
export type BridgeEvent = {
    [k: string]: unknown | undefined;
};
/**
 * An MCP server the caller owns and wants bound into the harness. Tool handlers stay in the caller.
 */
export type McpServer = McpHttpServer | McpStdioServer;
export type ControlResponse = {
    ok: true;
    result: unknown;
} | {
    ok: false;
    error: BridgeError;
};
/**
 * A LaunchRequest without prompt, plus the exact native conversation to reopen. If the adapter cannot target that ID safely it returns unsupported. It never substitutes the latest conversation or a new one.
 */
export type ResumeRequest = LaunchRequest & {
    conversationId: string;
    prompt?: never;
};
/**
 * Inside the adapter directory. No .. segments.
 */
export type RelativePath = string;
/**
 * Inside the adapter directory. No .. segments.
 */
export type RelativePath1 = string;
export interface Contract {
    Request?: Request;
    BindingResponse?: BindingResponse;
    HelloArgs?: HelloArgs;
    HelloResult?: HelloResult;
    SnapshotResult?: SnapshotResult;
    SubscribeArgs?: SubscribeArgs;
    SubscribeResult?: SubscribeResult;
    DeliverArgs?: DeliverArgs;
    DeliverResult?: DeliverResult;
    InjectContextArgs?: InjectContextArgs;
    InjectContextResult?: InjectContextResult;
    EventFrame?: EventFrame;
    BridgeEvent?: BridgeEvent;
    WhoamiResult?: WhoamiResult;
    Capability?: Capability;
    SessionRef?: SessionRef;
    ErrorCode?: ErrorCode;
    BridgeError?: BridgeError;
    SecretRef?: SecretRef;
    Receipt?: Receipt;
    Attention?: Attention;
    McpServer?: McpServer;
    McpHttpServer?: McpHttpServer;
    McpStdioServer?: McpStdioServer;
    BindingRecord?: BindingRecord;
    ControlResponse?: ControlResponse;
    DescribeRequest?: DescribeRequest;
    DescribeResult?: DescribeResult;
    ProbeRequest?: ProbeRequest;
    ProbeResult?: ProbeResult;
    LaunchRequest?: LaunchRequest;
    ResumeRequest?: ResumeRequest;
    LaunchPlan?: LaunchPlan;
    CleanupRequest?: CleanupRequest;
    CleanupResult?: CleanupResult;
    CheckRequest?: CheckRequest;
    CheckResult?: CheckResult;
    RelativePath?: RelativePath;
    Manifest?: Manifest;
}
export interface BridgeError {
    code: ErrorCode;
    /**
     * Safe to show an operator. No secrets, tokens or prompt content.
     */
    message: string;
    retryable: boolean;
    /**
     * Opaque pointer to local diagnostics, for example a log line ID.
     */
    diagnosticRef?: string;
}
export interface HelloArgs {
    /**
     * Free-form consumer name for diagnostics, e.g. switchboard or relay.
     */
    client: string;
    /**
     * At most one owner connection at a time. A second owner gets busy until the first disconnects.
     */
    role: "owner" | "subscriber";
    /**
     * The client's Bridge major version. A different major gets unsupported.
     */
    bridgeMajor: number;
}
export interface HelloResult {
    adapterId: string;
    adapterRevision: number;
    bridgeVersion: string;
    session: SessionRef;
    capabilities: Capability[];
}
export interface SessionRef {
    /**
     * Owner-assigned session ID, stable across restarts of the same terminal record.
     */
    id: string;
    /**
     * Incremented by the owner each time it spawns a new process for the session. A request for an older generation is refused.
     */
    generation: number;
}
export interface SnapshotResult {
    /**
     * Sequence number of the last event reflected in this snapshot.
     */
    seq: number;
    /**
     * null until the harness has confirmed one. An empty startup thread is never reported as a conversation.
     */
    conversationId: string | null;
    title: string | null;
    titleSource?: "native" | "generated" | null;
    model?: string | null;
    /**
     * Account or config-home identifier the adapter can see, for example a config directory path.
     */
    profile?: string | null;
    /**
     * The harness can accept a delivery now or soon. False while starting or in a dialog the adapter cannot safely type into.
     */
    ready: boolean;
    turn: "idle" | "busy" | "unknown";
    attention: Attention[];
    cwd: string | null;
    harnessPid?: number | null;
}
export interface Attention {
    key: string;
    kind: "approval" | "question";
    since: string;
}
export interface SubscribeArgs {
    /**
     * Resume after this event. If it is older than the binding's buffer the result has gap: true and the client must take a snapshot.
     */
    afterSeq?: number;
    /**
     * Event types to receive. Absent means all.
     */
    types?: string[];
}
export interface SubscribeResult {
    /**
     * Current last sequence number.
     */
    seq: number;
    gap: boolean;
}
export interface DeliverArgs {
    /**
     * Already rendered by the caller. Delivered as one user turn.
     */
    content: string;
    /**
     * Same key and content returns the existing receipt. Same key with different content, mode or interrupt gets conflict.
     */
    idempotencyKey: string;
    /**
     * Queue order only: immediate goes ahead of active. Neither interrupts a running turn.
     */
    mode?: "active" | "immediate";
    /**
     * Interrupt a running turn to deliver now. Requires the deliver.interrupt capability, otherwise unsupported.
     */
    interrupt?: boolean;
}
export interface DeliverResult {
    deliveryId: string;
    /**
     * delivered: the harness acknowledged receipt of this exact content. uncertain: dispatched without a matching acknowledgement. Never retry it through another transport.
     */
    state: "queued" | "delivered" | "failed" | "uncertain";
    reason?: BridgeError;
    /**
     * The conversation the content went to, once dispatched.
     */
    conversationId?: string | null;
}
export interface InjectContextArgs {
    /**
     * One slot per key per binding. Setting it again replaces the previous content.
     */
    key: string;
    /**
     * null clears the slot.
     */
    content?: string | null;
    /**
     * nextTurn: added to the next model turn once, then cleared. nextAction: added at the next tool result or turn start, whichever comes first, then cleared; needs capability injectContext.nextAction, otherwise unsupported. everyTurn: added to every turn until replaced or cleared.
     */
    scope: "nextTurn" | "nextAction" | "everyTurn";
}
export interface InjectContextResult {
    accepted: true;
}
export interface EventFrame {
    event: BridgeEvent;
}
/**
 * Answered only if the connecting peer (SO_PEERCRED, or /proc lookup of the peer socket) is the harness process or one of its descendants; otherwise forbidden. Inherited environment alone is not proof.
 */
export interface WhoamiResult {
    session: SessionRef;
    conversationId: string | null;
    harnessPid: number;
}
/**
 * A value the harness needs but which must not appear in argv, manifests or examples. env: read from this variable in the environment the caller spawns with.
 */
export interface SecretRef {
    env: string;
}
export interface Receipt {
    deliveryId: string;
    /**
     * delivered: the harness acknowledged receipt of this exact content. uncertain: dispatched without a matching acknowledgement. Never retry it through another transport.
     */
    state: "queued" | "delivered" | "failed" | "uncertain";
    reason?: BridgeError;
    /**
     * The conversation the content went to, once dispatched.
     */
    conversationId?: string | null;
}
export interface McpHttpServer {
    name: string;
    /**
     * For a harness that registers MCP tools under plain names, the prefix to use, e.g. relay_. Ignored where the harness namespaces tools itself, as every current one does.
     */
    toolPrefix?: string;
    /**
     * If true and the binding cannot be made, the launch is refused. It is never silently skipped.
     */
    required?: boolean;
    transport: "http";
    url: string;
    headers?: {
        [k: string]: (string | SecretRef) | undefined;
    };
}
/**
 * A local MCP server process the harness starts. The process (and its handlers) belongs to the caller; the adapter only wires it in.
 */
export interface McpStdioServer {
    name: string;
    /**
     * For a harness that registers MCP tools under plain names, the prefix to use, e.g. relay_. Ignored where the harness namespaces tools itself, as every current one does.
     */
    toolPrefix?: string;
    /**
     * If true and the binding cannot be made, the launch is refused. It is never silently skipped.
     */
    required?: boolean;
    transport: "stdio";
    /**
     * Absolute path.
     */
    command: string;
    args?: string[];
    env?: {
        [k: string]: (string | SecretRef) | undefined;
    };
}
/**
 * The registry file <registryDir>/<sessionId>.json every live binding writes next to (or pointing at) its socket. registryDir is $XDG_RUNTIME_DIR/harness-bridge, or /tmp/harness-bridge-<uid> when XDG_RUNTIME_DIR is unset; mode 0700.
 */
export interface BindingRecord {
    session: SessionRef;
    adapterId: string;
    socket: string;
    /**
     * PID of the harness process this binding serves. At most one binding per harness process.
     */
    harnessPid: number;
    bindingPid?: number;
    started: string;
    /**
     * caller: prepared through prepareLaunch. self: the harness was started directly and the adapter's installed plugin hosted the binding itself.
     */
    launchedBy: "caller" | "self";
}
export interface DescribeRequest {
}
export interface DescribeResult {
    id: string;
    revision: number;
    capabilities: Capability[];
}
export interface ProbeRequest {
    /**
     * Absolute path, already resolved by the caller against the spawn PATH.
     */
    executable: string;
}
export interface ProbeResult {
    installed: boolean;
    version?: string;
    /**
     * What this installed version can do, before check evidence is applied.
     */
    capabilities: Capability[];
    /**
     * Why manifest capabilities are missing for this version.
     */
    reasons?: {
        capability: string;
        message: string;
    }[];
}
export interface LaunchRequest {
    session: SessionRef;
    /**
     * Absolute path to the harness binary.
     */
    executable: string;
    /**
     * Operator-configured arguments for this executable/profile. The adapter decides where they go and may refuse ones that would break the binding.
     */
    extraArgs?: string[];
    cwd: string;
    /**
     * managed: a caller-supervised run that may carry a prompt, tool policy and instructions. interactive: an ordinary operator terminal.
     */
    mode: "interactive" | "managed";
    model?: string;
    /**
     * Initial user turn. Absent means start idle.
     */
    prompt?: string;
    /**
     * Caller instructions placed in the harness's system or developer context where supported. Otherwise refused if listed in required.
     */
    instructions?: string;
    mcpServers?: McpServer[];
    toolPolicy?: {
        /**
         * If present, only these tools (harness built-ins by the adapter's documented names, MCP tools as server.tool) may run without approval, and the rest are denied. If the harness cannot enforce this, the launch is refused.
         */
        allow?: string[];
    };
    binding: {
        /**
         * Absolute path. The launched session must listen here. Its parent directory exists with mode 0700.
         */
        socket: string;
    };
    /**
     * Private directory for this launch's generated files (hook configs, MCP configs). Created by the caller and removed after cleanup.
     */
    stateDir: string;
    /**
     * Refuse with unsupported or unverified, before anything is spawned, unless all of these will work.
     */
    required?: Capability[];
}
export interface LaunchPlan {
    /**
     * argv[0] is either the requested executable or a file inside the adapter directory (a wrapper). The caller verifies this and spawns it in cwd.
     *
     * @minItems 1
     */
    argv: [string, ...string[]];
    /**
     * Additions to the spawn environment.
     */
    env: {
        [k: string]: string | undefined;
    };
    unsetEnv?: string[];
    /**
     * Opaque. Passed back unchanged to cleanup exactly once after the session ends.
     */
    cleanup: {};
    /**
     * What the binding will offer for this launch.
     */
    capabilities: Capability[];
}
/**
 * Idempotent. Removes anything the plan created outside stateDir.
 */
export interface CleanupRequest {
    cleanup: {};
    stateDir: string;
}
export interface CleanupResult {
}
/**
 * Sent to a check entry from the manifest. The runner supplies an empty throwaway workdir and no credentials. The check must not touch the operator's harness configuration or sessions, and needs no network.
 */
export interface CheckRequest {
    executable: string;
    workdir: string;
    timeoutMs: number;
}
export interface CheckResult {
    result: "pass" | "fail" | "unavailable" | "unsupported";
    /**
     * Harness version actually exercised.
     */
    version?: string;
    /**
     * One redacted line for operators.
     */
    detail: string;
    /**
     * Redacted multi-line detail. No prompts, tokens or private paths beyond workdir.
     */
    diagnostics?: string;
}
export interface Manifest {
    /**
     * Unique across installed adapters. Must equal the directory name.
     */
    id: string;
    name: string;
    /**
     * Bumped on any behaviour change. Check evidence is keyed by it.
     */
    revision: number;
    entry: RelativePath1;
    /**
     * Basenames this adapter recognises, e.g. ["claude"]. Two installed adapters claiming one basename is reported as ambiguous. Neither wins.
     *
     * @minItems 1
     */
    executables: [string, ...string[]];
    /**
     * @minItems 1
     */
    platforms: ["linux", ..."linux"[]];
    /**
     * The most this adapter can do. probe narrows it per installed version.
     */
    capabilities: Capability[];
    /**
     * Every adapter ships at least one discoverable check, even if it only verifies launch.
     *
     * @minItems 1
     */
    checks: [
        {
            id: string;
            revision?: number;
            entry: RelativePath;
            /**
             * Capabilities that stay unverified until this check passes for the installed harness version. May be empty for a launch-only smoke check.
             */
            gates: Capability[];
        },
        ...{
            id: string;
            revision?: number;
            entry: RelativePath;
            /**
             * Capabilities that stay unverified until this check passes for the installed harness version. May be empty for a launch-only smoke check.
             */
            gates: Capability[];
        }[]
    ];
    minHarnessVersion?: string;
    homepage?: string;
}
