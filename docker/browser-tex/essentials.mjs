// Trace actual disk reads so the browser can prefetch only the base packages,
// font files and engine startup data for this particular TeX Live image.
import { createKernel } from "unkernel/node";
import { open, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const dir = resolve(process.argv[2] || "public/browser-tex/runtime");
const path = resolve(dir, "manifest.json");
const catalog = JSON.parse(await readFile(path, "utf8"));
for (const image of catalog.images) {
  const disk = await open(resolve(dir, image.file));
  const blocks = new Set();
  const distro = {
    size: image.size, readOnly: true,
    async read(offset, views) {
      for (const view of views) {
        const end = offset + view.byteLength;
        for (let i = Math.floor(offset / catalog.blockSize); i * catalog.blockSize < end; i++) blocks.add(i);
        const { bytesRead } = await disk.read(view, 0, view.byteLength, offset);
        if (bytesRead !== view.byteLength) throw Error("Incomplete disk read");
        offset = end;
      }
    },
    write() { throw Error("Read-only disk"); },
  };
  const vm = await createKernel({ distro, memoryMiB: 1024 });
  try {
    const result = await vm.exec("sh", ["-ec", String.raw`
      cd /tmp
      cat > probe.tex <<'TEX'
\documentclass{article}
\usepackage{amsmath,amssymb,graphicx,xcolor}
\begin{document}
Regular \textbf{bold} \textit{italic} \textsf{sans} $\sum x^2 \in \mathbb{R}$.
\end{document}
TEX
      pdflatex -no-shell-escape -interaction=nonstopmode -halt-on-error probe.tex
    `], {user:"user", timeout:180000});
    if (result.exitCode !== 0) throw Error(result.stdout.slice(-1200) + result.stderr);
    image.essentials = [...blocks].sort((a,b) => a-b);
    console.log(image.profile, blocks.size, "essential blocks");
  } finally {
    vm.stop();
    await disk.close();
  }
}
await writeFile(path, JSON.stringify(catalog) + "\n");
