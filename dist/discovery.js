// Finds installed adapters under operator-controlled roots. Never looks in a session's working
// directory. Malformed packages are isolated and reported; duplicates and ambiguous executables
// are reported without picking a winner.
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { check } from "./validate.js";
function insideDir(dir, rel) {
    const full = path.resolve(dir, rel);
    if (!existsSync(full))
        return null;
    const real = realpathSync(full);
    return real === dir || real.startsWith(dir + path.sep) ? real : null;
}
function executable(file) {
    try {
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
    }
    catch {
        return false;
    }
}
export function discoverAdapters(roots) {
    const found = [];
    const problems = [];
    for (const root of roots) {
        if (!path.isAbsolute(root)) {
            problems.push({ dir: root, message: "adapter root must be an absolute path" });
            continue;
        }
        if (!existsSync(root))
            continue;
        for (const name of readdirSync(root).sort()) {
            const raw = path.join(root, name);
            let dir;
            try {
                dir = realpathSync(raw);
                if (!statSync(dir).isDirectory())
                    continue;
            }
            catch {
                continue;
            }
            const manifestPath = path.join(dir, "manifest.json");
            if (!existsSync(manifestPath))
                continue;
            let manifest;
            try {
                manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
            }
            catch (e) {
                problems.push({ dir: raw, message: `manifest.json is not valid JSON: ${e.message}` });
                continue;
            }
            const invalid = check("manifest.schema.json", manifest);
            if (invalid) {
                problems.push({ dir: raw, message: `manifest.json: ${invalid}` });
                continue;
            }
            const m = manifest;
            if (m.id !== name) {
                problems.push({ dir: raw, message: `manifest id "${m.id}" does not match directory name "${name}"` });
                continue;
            }
            const entry = insideDir(dir, m.entry);
            if (!entry || !executable(entry)) {
                problems.push({ dir: raw, message: `entry ${m.entry} is missing, not executable or outside the adapter` });
                continue;
            }
            const badCheck = m.checks.find((c) => { const p = insideDir(dir, c.entry); return !p || !executable(p); });
            if (badCheck) {
                problems.push({ dir: raw, message: `check ${badCheck.id}: ${badCheck.entry} is missing, not executable or outside the adapter` });
                continue;
            }
            if (new Set(m.checks.map((c) => c.id)).size !== m.checks.length) {
                problems.push({ dir: raw, message: "duplicate check ids" });
                continue;
            }
            found.push({ manifest: m, dir, entry });
        }
    }
    // Duplicate ids: report and exclude all copies.
    const byIdCount = new Map();
    for (const a of found)
        byIdCount.set(a.manifest.id, [...(byIdCount.get(a.manifest.id) ?? []), a]);
    const adapters = [];
    for (const [id, list] of byIdCount) {
        if (list.length > 1)
            for (const a of list)
                problems.push({ dir: a.dir, message: `adapter id "${id}" is installed more than once` });
        else
            adapters.push(list[0]);
    }
    const claims = new Map();
    for (const a of adapters)
        for (const exe of a.manifest.executables)
            claims.set(exe, [...(claims.get(exe) ?? []), a.manifest.id]);
    const ambiguous = [...claims].filter(([, ids]) => ids.length > 1).map(([executable, adapterIds]) => ({ executable, adapterIds }));
    const ambiguousSet = new Set(ambiguous.map((a) => a.executable));
    return {
        adapters,
        problems,
        ambiguous,
        forExecutable(exe) {
            const base = path.basename(exe);
            if (ambiguousSet.has(base))
                return null;
            return adapters.find((a) => a.manifest.executables.includes(base)) ?? null;
        },
        byId(id) { return adapters.find((a) => a.manifest.id === id) ?? null; },
    };
}
