// Ships the schemas, fixtures and adapters inside the package, so validation and adapter discovery
// need no repo checkout. Adapters resolve harness-bridge/binding through package self-reference.
import { cpSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
for (const dir of ["contracts", "adapters"]) {
  rmSync(path.resolve(here, "..", dir), { recursive: true, force: true });
  cpSync(path.resolve(here, "../../..", dir), path.resolve(here, "..", dir), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`) && !src.includes(`${path.sep}test${path.sep}`) && !src.endsWith(`${path.sep}test`),
  });
}
