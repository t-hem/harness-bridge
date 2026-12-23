// Schema validation against the contract files shipped with the package (or the repo checkout
// when running from source).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const here = path.dirname(fileURLToPath(import.meta.url));

export function contractsDir(): string {
  for (const candidate of [path.resolve(here, "../contracts"), path.resolve(here, "../../../contracts")]) {
    if (existsSync(path.join(candidate, "schemas", "binding.schema.json"))) return candidate;
  }
  throw new Error("Harness Bridge contract schemas not found");
}

let ajv: InstanceType<typeof Ajv2020.default> | null = null;

function instance(): InstanceType<typeof Ajv2020.default> {
  if (ajv) return ajv;
  ajv = new Ajv2020.default({ strict: false, allErrors: true });
  addFormats.default(ajv);
  const dir = path.join(contractsDir(), "schemas");
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".schema.json"))) ajv.addSchema(JSON.parse(readFileSync(path.join(dir, f), "utf8")));
  return ajv;
}

/** Returns null if valid, else a short description of the first problems. */
export function check(schemaRef: string, value: unknown): string | null {
  const validate = instance().getSchema(schemaRef);
  if (!validate) throw new Error(`unknown schema ${schemaRef}`);
  if (validate(value)) return null;
  return (validate.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`).join("; ");
}
