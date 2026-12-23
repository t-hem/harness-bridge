// For process managers (the session owner): adapter discovery and control operations.
export { discoverAdapters, type Discovery, type InstalledAdapter, type DiscoveryProblem } from "./discovery.js";
export { describe, probe, prepare, cleanup, runCheck, runJson, type RunOptions } from "./control.js";
export { check as validate, contractsDir } from "./validate.js";
export { listRecords, registryDir } from "./binding/registry.js";
