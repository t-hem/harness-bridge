import type { Manifest } from "./generated/contract.js";
export interface InstalledAdapter {
    manifest: Manifest;
    /** Real path of the adapter directory. */
    dir: string;
    /** Absolute path of the control entry. */
    entry: string;
}
export interface DiscoveryProblem {
    dir: string;
    message: string;
}
export interface Discovery {
    adapters: InstalledAdapter[];
    problems: DiscoveryProblem[];
    /** Executable basenames claimed by more than one adapter. */
    ambiguous: {
        executable: string;
        adapterIds: string[];
    }[];
    /** The adapter for an executable path or basename, or null if none or ambiguous. */
    forExecutable(executable: string): InstalledAdapter | null;
    byId(id: string): InstalledAdapter | null;
}
export declare function discoverAdapters(roots: readonly string[]): Discovery;
