// Backfill older images that predate the bundled Fontconfig cache.
import { createKernel } from "unkernel/node";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

const dir = resolve(process.argv[2] || "public/browser-tex/runtime");
const path = resolve(dir, "manifest.json");
const catalog = JSON.parse(await readFile(path, "utf8"));
for (const image of catalog.images) {
  const vm = await createKernel({ distro: resolve(dir, image.file), memoryMiB: 1024 });
  try {
    const result = await vm.exec("sh", ["-ec", `
      export HOME=/tmp XDG_CACHE_HOME=/tmp/cache
      mkdir -p "$XDG_CACHE_HOME"
      fc-cache >&2
      tar -czf - -C "$XDG_CACHE_HOME" fontconfig
    `], {user:"user", encoding:"buffer", maxBuffer:64 * 1024 * 1024, timeout:900000});
    if (result.exitCode !== 0 || !result.stdout.length) throw Error(new TextDecoder().decode(result.stderr));
    image.fontconfig = createHash("sha256").update(result.stdout).digest("hex");
    await writeFile(resolve(dir, image.fontconfig + ".tar.gz"), result.stdout);
    console.log(image.profile, result.stdout.length, "font cache bytes");
  } finally {
    vm.stop();
  }
}
await writeFile(path, JSON.stringify(catalog) + "\n");
