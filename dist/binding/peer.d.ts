import type net from "node:net";
/** PIDs holding the other end of this connection, or null if it cannot be determined. */
export declare function peerPids(sock: net.Socket): number[] | null;
/** True if pid is ancestor or one of its descendants. */
export declare function descendsFrom(pid: number, ancestor: number): boolean;
