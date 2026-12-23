// Generates src/generated/contract.ts from ../../contracts/schemas. The schemas are the source of
// truth; never edit the output. Definitions from every schema file are merged into one namespace;
// the two that collide (Response) are prefixed with their file's name.
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "json-schema-to-typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, "../../../contracts/schemas");
const files = readdirSync(dir).filter((f) => f.endsWith(".schema.json")).sort();
const prefix = { "binding.schema.json": "Binding", "control.schema.json": "Control" };
const collide = new Set(["Response"]);
// Names that would shadow a global in TypeScript.
const rename = { Error: "BridgeError", Event: "BridgeEvent" };
const nameOf = (file, def) => rename[def] ?? (collide.has(def) ? (prefix[file] ?? "") + def : def);
const defs = {};
const rewrite = (file, node) => {
  if (Array.isArray(node)) return node.map((n) => rewrite(file, n));
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === "$ref" && typeof v === "string") {
        const [target, frag] = v.split("#");
        const def = frag.replace("/$defs/", "");
        out[k] = "#/$defs/" + nameOf(target || file, def);
      } else if (k !== "$id" && k !== "$schema") out[k] = rewrite(file, v);
    }
    return out;
  }
  return node;
};
for (const file of files) {
  const schema = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
  for (const [def, body] of Object.entries(schema.$defs ?? {})) defs[nameOf(file, def)] = { ...rewrite(file, body), title: nameOf(file, def) };
  if (file === "manifest.schema.json") {
    const { $defs, ...root } = schema;
    defs.Manifest = { ...rewrite(file, root), title: "Manifest" };
  }
}
const root = { title: "Contract", type: "object", additionalProperties: false, properties: Object.fromEntries(Object.keys(defs).map((k) => [k, { $ref: "#/$defs/" + k }])), $defs: defs };
const ts = await compile(root, "Contract", { bannerComment: "/* Generated from contracts/schemas by scripts/gen-types.mjs. Do not edit. */", additionalProperties: false, strictIndexSignatures: true, format: true });
mkdirSync(path.resolve(here, "../src/generated"), { recursive: true });
writeFileSync(path.resolve(here, "../src/generated/contract.ts"), ts);
console.log(`generated ${Object.keys(defs).length} types`);
