// Ships the schemas and fixtures inside the package so validation needs no repo checkout.
import { cpSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
cpSync(path.resolve(here, "../../../contracts"), path.resolve(here, "../contracts"), { recursive: true });
