import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const dir = resolve(process.argv[2] || "public/browser-tex/runtime");
const path = resolve(dir, "manifest.json");
const catalog = JSON.parse(await readFile(path, "utf8"));
catalog.pdftex = {};
for (const file of ["busytex.wasm", "tex.bin"]) {
  catalog.pdftex[file] = createHash("sha256").update(await readFile(resolve(dir, "pdftex", file))).digest("hex");
}
await writeFile(path, JSON.stringify(catalog) + "\n");
