// Peer credentials for whoami. Node exposes no SO_PEERCRED, so the peer of an accepted Unix
// socket is found through sock_diag via `ss`: our end's inode → its peer's inode → the process
// holding that inode. Then the process ancestry is walked through /proc.
import { execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
function inodeOfFd(fd) {
    try {
        const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/self/fd/${fd}`));
        return m ? Number(m[1]) : null;
    }
    catch {
        return null;
    }
}
function socketFd(sock) {
    // Internal but stable on Linux: the libuv handle's file descriptor.
    const handle = sock._handle;
    return typeof handle?.fd === "number" && handle.fd >= 0 ? handle.fd : null;
}
/** PIDs holding the other end of this connection, or null if it cannot be determined. */
export function peerPids(sock) {
    const fd = socketFd(sock);
    const local = fd === null ? null : inodeOfFd(fd);
    if (local === null)
        return null;
    let table;
    try {
        table = execFileSync("ss", ["-xpH"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
    }
    catch {
        return null;
    }
    // Columns: Netid State Recv-Q Send-Q Local-Address Local-Inode Peer-Address Peer-Inode [Process]
    const rows = table.split("\n").map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 8);
    const ours = rows.find((c) => Number(c[5]) === local);
    if (!ours)
        return null;
    const peer = Number(ours[7]);
    const theirs = rows.find((c) => Number(c[5]) === peer);
    if (!theirs)
        return null;
    const pids = [...theirs.slice(8).join(" ").matchAll(/pid=(\d+)/g)].map((m) => Number(m[1]));
    return pids.length ? [...new Set(pids)] : null;
}
function parentOf(pid) {
    try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        // The command name may contain spaces and parentheses; fields resume after the last ')'.
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ppid = Number(rest[1]);
        return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
    }
    catch {
        return null;
    }
}
/** True if pid is ancestor or one of its descendants. */
export function descendsFrom(pid, ancestor) {
    let current = pid;
    for (let depth = 0; current !== null && depth < 64; depth++) {
        if (current === ancestor)
            return true;
        current = parentOf(current);
    }
    return false;
}
