// Build trusted class formats using the exact pdfTeX binary shipped to browsers.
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
    image.beamer = {};
    for (const [name, options] of [["wide", "[aspectratio=169]"], ["standard", ""]]) {
      const result = await vm.exec("sh", ["-ec", String.raw`
        cd /tmp
        printf '%s\n' "\\documentclass$1{beamer}" '\dump' > class.tex
        pdflatex -ini -no-shell-escape -interaction=nonstopmode -halt-on-error -jobname=overbranch '&pdflatex' class.tex
      `, "sh", options], {user:"user", timeout:240000});
      if (result.exitCode !== 0) throw Error(result.stdout.slice(-1200) + result.stderr);
      const fmt = await vm.exec("cat", ["/tmp/overbranch.fmt"], {user:"user",encoding:"buffer"});
      if (fmt.exitCode !== 0 || !fmt.stdout.length) throw Error("Empty format");
      const digest = createHash("sha256").update(fmt.stdout).digest("hex");
      await writeFile(resolve(dir, digest + ".fmt"), fmt.stdout);
      image.beamer[name] = digest;
      console.log(image.profile, name, fmt.stdout.length);
    }
  } finally {
    vm.stop();
  }
}
await writeFile(path, JSON.stringify(catalog) + "\n");
