// Run against the published artifact directory before enabling Browser mode.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { zipSync } from "fflate";
import { chromium } from "playwright";
import ts from "typescript";

const artifacts = resolve(process.argv[2] || "public/browser-tex/runtime");
const manifest = JSON.parse(await readFile(resolve(artifacts, "manifest.json"), "utf8"));
const profiles = process.argv[3] ? [process.argv[3]] : manifest.images.map((image) => image.profile);
const smoke = resolve("docker/smoke-tests");
const worker = resolve("public/browser-tex/worker.mjs");
const directWorker = resolve("public/browser-tex/pdftex-worker.js");
const fontCache = resolve("public/browser-tex/font-cache.mjs");
const perfEngine = process.env.BROWSER_TEX_PERF_ENGINE;
const testResources = process.env.BROWSER_TEX_RESOURCE_SMOKE === "1";
const perfRuns = Number(process.env.BROWSER_TEX_PERF_RUNS ?? 5);
let runtimeRequests = 0;
let rangeBytes = 0;
let ranges = [];
const server = createServer(async (req, res) => {
  if (testResources) {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "credentialless");
  }
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/") return res.writeHead(200, { "content-type": "text/html" }).end("<title>Browser TeX smoke</title>");
  const file = path === "/pdftex-worker.js" ? directWorker :
    path === "/worker.mjs" ? worker : path === "/font-cache.mjs" ? fontCache : resolve(artifacts, "." + path);
  if (file !== directWorker && file !== worker && file !== fontCache && !file.startsWith(artifacts + sep)) return res.writeHead(404).end();
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return res.writeHead(404).end();
  if (/\.(?:wasm|erofs|bin|fmt|tar\.gz)$/.test(path) || path.endsWith("/busytex.js")) runtimeRequests++;
  const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end || end >= info.size) return res.writeHead(416).end();
    rangeBytes += end - start + 1;
    ranges.push(`${path}:${start}`);
    res.writeHead(206, {
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "content-length": end - start + 1,
    });
    createReadStream(file, { start, end }).pipe(res);
  } else {
    const type = /\.m?js$/.test(file) ? "text/javascript" : file.endsWith(".wasm") ? "application/wasm" : "application/octet-stream";
    res.writeHead(200, { "content-type": type, "content-length": info.size });
    createReadStream(file).pipe(res);
  }
});

async function configurePage(context, deviceRam = 0) {
  const page = await context.newPage();
  if (process.env.BROWSER_TEX_BEAMER_SMOKE || process.env.BROWSER_TEX_REPORT_SMOKE) page.on("console", msg => console.log(msg.text()));
  await page.goto(origin);
  await page.evaluate(() => {
    const worker = new Worker("/worker.mjs", { type: "module" });
    let id = 0;
    window.call = (kind, data, cancel = false) => new Promise((resolve, reject) => {
      const requestId = ++id;
      const expire = () => finish(new Error(`Timed out in ${kind}`));
      let timer = setTimeout(expire, kind === "prepareFonts" ? 900_000 : 300_000);
      const deadline = kind === "compile" ? setTimeout(expire, 3_600_000) : undefined;
      function finish(error, result) {
        clearTimeout(timer);
        clearTimeout(deadline);
        worker.removeEventListener("message", listener);
        worker.removeEventListener("error", workerError);
        if (error) reject(error);
        else resolve(result);
      }
      function listener({ data: reply }) {
        if (reply.id !== requestId) return;
        if (reply.progress) {
          if (kind === "compile") {
            clearTimeout(timer);
            timer = setTimeout(expire, 300_000);
          }
          if (kind === "preload") (window.setupSteps ??= []).push(reply.progress);
          if (window.traceBeamer) console.debug(reply.progress);
          if (reply.progress.startsWith("TeX › ")) window.sawTexOutput = true;
          return;
        }
        finish(reply.error ? new Error(reply.error) : null, reply.value);
      }
      const workerError = (event) => finish(new Error(event.message || "Browser TeX worker did not start"));
      worker.addEventListener("message", listener);
      worker.addEventListener("error", workerError);
      worker.postMessage({ id: requestId, kind, data });
      if (cancel) worker.postMessage({ id: requestId, kind: "cancel" });
    });
  });
  await page.evaluate((deviceRam) => window.call("catalog", { url: location.origin + "/manifest.json", deviceRam }), deviceRam);
  return page;
}

async function checkProjectAssets(context) {
  const page = await context.newPage();
  try {
    const projectModule = ts.transpileModule(await readFile(resolve("lib/browser-tex/project.ts"), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    }).outputText.replace('"fflate"', '"/test-fflate.mjs"')
      .replace('import { authFetch } from "@/lib/api-client";', 'const authFetch = fetch;');
    await page.route("**/test-project.mjs", (route) => route.fulfill({ contentType: "text/javascript", body: projectModule }));
    await page.route("**/test-fflate.mjs", (route) => route.fulfill({
      contentType: "text/javascript", path: resolve("node_modules/fflate/esm/browser.js"),
    }));

    const sources = { "main.tex": Buffer.from("saved"), "chapter.tex": Buffer.from("source") };
    const files = Object.entries(sources).map(([path, bytes]) => ({
      path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"),
    }));
    const manifest = { main: "main.tex", files, scope: "a".repeat(64), revision: "b".repeat(64) };
    const downloads = [];
    let access = true;
    let stall = false;
    await page.route("**/test-assets", (route) => {
      const request = route.request();
      if (!access) return route.fulfill({ status: 403, json: { detail: "Access revoked" } });
      if (stall) return;
      if (request.method() === "GET") {
        const etag = `"${manifest.scope}:${manifest.revision}"`;
        return request.headers()["if-none-match"] === etag
          ? route.fulfill({ status: 304, headers: { etag } })
          : route.fulfill({ json: manifest, headers: { etag } });
      }
      const { paths, revision } = request.postDataJSON();
      downloads.push({ paths, revision });
      return route.fulfill({ body: Buffer.from(zipSync(Object.fromEntries(paths.map((path) => [path, sources[path]])), { level: 0 })) });
    });
    await page.goto(origin);
    const openProject = () => page.evaluate(async (main) => {
      const { BrowserProject } = await import("/test-project.mjs");
      const project = new BrowserProject("/test-assets");
      window.readTestProject = (main = "saved") => project.forCompile(new AbortController().signal,
        () => new Map([["main.tex", main], ["chapter.tex", "edited"]]));
      const { files } = await window.readTestProject(main);
      return Object.fromEntries(await Promise.all(files.map(async ({ path, data }) => [path, await data.text()])));
    }, sources["main.tex"].toString());
    const snapshot = await openProject();
    assert.deepEqual(snapshot, { "main.tex": "saved", "chapter.tex": "source" });
    await page.evaluate(() => window.readTestProject());
    assert.deepEqual(downloads, [{ paths: ["chapter.tex"], revision: manifest.revision }]);

    sources["main.tex"] = Buffer.from("newer");
    files[0].sha256 = createHash("sha256").update(sources["main.tex"]).digest("hex");
    manifest.revision = "c".repeat(64);
    const editedMain = await page.evaluate(async () => {
      const { files } = await window.readTestProject("newer");
      return files.find(({ path }) => path === "main.tex").data.text();
    });
    assert.equal(editedMain, "newer");
    assert.equal(downloads.length, 1, "A saved edit already present in the editor triggered a ZIP download");

    await page.reload();
    assert.deepEqual(await openProject(), { "main.tex": "newer", "chapter.tex": "source" });
    assert.equal(downloads.length, 1, "Reloading the editor downloaded cached files");
    sources["figure.png"] = Buffer.from([137, 80, 78, 71]);
    files.push({ path: "figure.png", size: 4, sha256: createHash("sha256").update(sources["figure.png"]).digest("hex") });
    manifest.revision = "d".repeat(64);
    const figure = await page.evaluate(async () => {
      const { files } = await window.readTestProject("newer");
      return Array.from(new Uint8Array(await files.find(({ path }) => path === "figure.png").data.arrayBuffer()));
    });
    assert.deepEqual(figure, [137, 80, 78, 71]);
    assert.deepEqual(downloads.at(-1).paths, ["figure.png"]);
    sources["chapter.tex"] = Buffer.from("second");
    files[1].sha256 = createHash("sha256").update(sources["chapter.tex"]).digest("hex");
    files.pop();
    manifest.revision = "e".repeat(64);
    assert.deepEqual(await openProject(), { "main.tex": "newer", "chapter.tex": "second" });
    assert.deepEqual(downloads.at(-1).paths, ["chapter.tex"]);
    assert.equal(downloads.length, 3);

    stall = true;
    const availableOffline = await page.evaluate(async () => {
      const { offline, files } = await window.readTestProject();
      return { offline, paths: files.map(({ path }) => path) };
    });
    assert.deepEqual(availableOffline, { offline: true, paths: ["main.tex", "chapter.tex"] });
    stall = false;
    access = false;
    await assert.rejects(page.evaluate(() => window.readTestProject()), /Access revoked/);
    await page.unroute("**/test-assets");
    await context.setOffline(true);
    await assert.rejects(page.evaluate(() => window.readTestProject()), /Could not connect/);
  } finally {
    await context.setOffline(false);
    await page.close();
  }
}

async function compile(page, profile, engine, sources, main, { stage = "fixture", offline = false, expectError = false } = {}) {
  const setupStarted = performance.now();
  const setup = await page.evaluate((data) => window.call("prepareFonts", data), { profile, engine, mainHeader: sources[main], offline });
  if (setup.prepared) console.log(`${profile} ${engine} font setup: ${Math.round(performance.now() - setupStarted)} ms`);
  assert(!setup.cacheWarning, "Font cache was not durable");
  const started = setup.prepared ? performance.now() : setupStarted;
  const response = await page.evaluate(async ({ profile, engine, sources, main, offline }) => {
    const files = Object.entries(sources).map(([path, content]) => ({
      path, data: new Blob([Array.isArray(content) ? Uint8Array.from(content) : content]),
    }));
    const result = await window.call("compile", { files, main, mainHeader: sources[main], engine, profile, offline });
    return {
      log: result.log,
      sync: result.sync,
      buildId: result.buildId,
      metrics: result.metrics,
      cacheWarning: result.cacheWarning,
      signature: result.pdf ? new TextDecoder().decode(result.pdf.subarray(0, 5)) : "",
    };
  }, { profile, engine, sources, main, offline }).catch((error) => {
    throw new Error(`${profile} ${engine} ${main}: ${error.message}`, { cause: error });
  });
  assert.equal(response.signature, expectError ? "" : "%PDF-", response.log);
  assert(!response.cacheWarning, "Some TeX assets were not cached durably");
  if (engine === "LuaLaTeX" && !expectError) {
    assert.doesNotMatch(response.log, /Font names database not found|This can take several minutes/i);
  }
  response.elapsedMs = performance.now() - started;
  console.log(`${profile} ${engine} ${main} (${stage}): ${Math.round(response.elapsedMs)} ms` +
    (response.metrics ? ` (${Math.round(response.metrics.compileMs)} ms in TeX)` : ""));
  return response;
}

const main = "paper/main.tex";
const article = {
  [main]: String.raw`\documentclass{article}
\usepackage{graphicx}
\begin{document}
\input{chapter}
\includegraphics[width=1cm]{figures/dot.png}
\end{document}`,
  "paper/chapter.tex": String.raw`\typeout{OVERBRANCH-CHAPTER-A}A locally compiled chapter.`,
  "paper/figures/dot.png": [...Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==", "base64")],
  "paper/notes.tex": "Unused project notes.",
};

async function checkBibliography(page, profile) {
  const bibliography = {
    "bib.tex": await readFile(resolve(smoke, "bib.tex"), "utf8"),
    "refs.bib": await readFile(resolve(smoke, "refs.bib"), "utf8"),
  };
  await compile(page, profile, "pdfLaTeX", bibliography, "bib.tex");
  bibliography["bib.tex"] = bibliography["bib.tex"].replace("\\end{document}", "A body edit.\\end{document}");
  const bodyEdit = await compile(page, profile, "pdfLaTeX", bibliography, "bib.tex", { stage: "body edit with bibliography" });
  assert.doesNotMatch(bodyEdit.log, /Run number \d+ of rule 'biber/i);
  bibliography["refs.bib"] = bibliography["refs.bib"].replace("On Testing", "On Caching");
  const updated = await compile(page, profile, "pdfLaTeX", bibliography, "bib.tex", { stage: "same-size bibliography edit" });
  assert.match(updated.log, /Run number \d+ of rule 'biber/i);
}

async function checkPerformance(context, profile) {
  const articles = { pdfLaTeX: article };
  for (const [engine, filename] of [["XeLaTeX", "xelatex_fontspec.tex"], ["LuaLaTeX", "lualatex_math.tex"]]) {
    const text = await readFile(resolve(smoke, filename), "utf8");
    articles[engine] = { [filename]: text.replaceAll("Times New Roman", "Tinos").replaceAll("Arial", "Arimo") };
  }
  if (perfEngine === "bibliography") {
    const page = await configurePage(context);
    await checkBibliography(page, profile);
    await page.close();
    return;
  }
  assert(perfEngine === "all" || Object.hasOwn(articles, perfEngine), "Unknown performance fixture");
  assert(Number.isInteger(perfRuns) && perfRuns > 0, "Invalid performance run count");
  const slow = [];
  for (const [engine, sources] of Object.entries(articles)) {
    if (perfEngine !== "all" && engine !== perfEngine) continue;
    const entry = Object.keys(sources)[0];
    let page = await configurePage(context);
    await compile(page, profile, engine, sources, entry, { stage: "initial fixture" });
    await page.close();
    page = await configurePage(context);
    const times = [];
    for (let index = 0; index < perfRuns; index++) {
      const edited = { ...sources, [entry]: sources[entry].replace("\\end{document}", `Edit ${index + 1}.\\end{document}`) };
      if (index === 0 && engine === "pdfLaTeX") {
        // Exercise a newly introduced figure path alongside the already cached binary.
        edited["paper/figures/added.png"] = edited["paper/figures/dot.png"];
        edited[entry] = edited[entry].replace("\\end{document}", "\\includegraphics[width=1cm]{figures/added.png}\\end{document}");
      }
      const start = ranges.length;
      const result = await compile(page, profile, engine, edited, entry, { stage: `prepared edit ${index + 1}` });
      assert(!ranges.slice(start).some((range) => ranges.slice(0, start).includes(range)), "A cached image block was downloaded again");
      times.push(result.elapsedMs);
      if (result.elapsedMs > 50_000) slow.push(`${profile} ${engine} edit ${index + 1} (${Math.round(result.elapsedMs)} ms)`);
    }
    times.sort((a, b) => a - b);
    console.log(`${profile} ${engine} prepared median: ${Math.round((times[Math.floor((times.length - 1) / 2)] + times[Math.floor(times.length / 2)]) / 2)} ms`);
    await page.close();
  }
  assert.equal(slow.length, 0, `Prepared compiles exceeded 50 seconds: ${slow.join(", ")}`);
}
await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
const origin = "http://127.0.0.1:" + server.address().port;
const storage = await mkdtemp(resolve(tmpdir(), "overbranch-tex-smoke-"));
const browserOptions = { executablePath: process.env.CHROMIUM_PATH || undefined };
let context;
try {
  for (const profile of profiles) {
    const image = manifest.images.find((item) => item.profile === profile);
    assert(image, `The catalog has no ${profile} image`);
    const compileDirectory = resolve(storage, `${profile}-compile`);
    context = await chromium.launchPersistentContext(compileDirectory, browserOptions);
    if (testResources) {
      for (const [ram, memoryMiB] of [[4, 1024], [8, 3072], [12, 4096], [16, 6144]]) {
        const page = await configurePage(context, ram);
        const expectedCpus = await page.evaluate(() => {
          if (!crossOriginIsolated) throw new Error("The resource test requires an isolated document");
          return Math.min(16, Math.max(1, Math.floor(navigator.hardwareConcurrency / 2)));
        });
        const resources = await page.evaluate((profile) => window.call("warm", { profile }), profile);
        console.log(`${profile}, ${ram} GiB device: ${resources.cpus} vCPUs, ${resources.memoryMiB} MiB guest RAM`);
        assert.deepEqual(resources, { cpus: expectedCpus, memoryMiB: ram === 16 && !manifest.memory64Kernel ? 4096 : memoryMiB });
        if (ram === 4) await compile(page, profile, "pdfLaTeX", article, main, { stage: "multicore" });
        await page.close();
      }
      await context.close();
      continue;
    }
    await checkProjectAssets(context);
    if (process.env.BROWSER_TEX_REPORT_SMOKE) {
      const { reportFixture } = await import("./report-fixture.mjs");
      const page = await configurePage(context);
      await page.evaluate(() => { window.traceBeamer = true; });
      for (const title of ["Example", "Revised", "Text edit"]) {
        const result = await compile(page, profile, "pdfLaTeX", {"main.tex": title === "Text edit" ? reportFixture("Revised").replace("Measurement 1", "Observation 1") : reportFixture(title)}, "main.tex", {stage:title});
        assert(result.metrics.passes, "Did not use direct WebAssembly");
        if (title === "Text edit") assert.equal(result.metrics.passes, 1);
        const last = result.log.split(/\nPass \d+\n/).at(-1);
        assert.match(last, /58 pages/);
        assert.doesNotMatch(last, /undefined (references|citations)|Rerun to get/i);
        assert(result.sync);
        const source = await page.evaluate(buildId => window.call("sync", {buildId, page:4, x:170, y:180}), result.buildId);
        assert.equal(source?.file, "main.tex");
      }
      await context.close();
      continue;
    }
    if (process.env.BROWSER_TEX_CACHE_SMOKE) {
      const preload = async (page, engine) => {
        const result = await page.evaluate(data => window.call("preload", data), { profile, engine });
        assert(!result.cacheWarning);
      };
      const first = await configurePage(context);
      await preload(first, "pdfLaTeX");
      assert.equal(rangeBytes, image.size, "First preload did not cache the complete image");
      const steps = await first.evaluate(() => window.setupSteps);
      assert(steps.some(step => step.endsWith("· 0%")));
      assert(steps.some(step => step.endsWith("· 100%")));
      console.log("Preloaded", rangeBytes, "bytes");
      await compile(first, profile, "pdfLaTeX", article, main, {stage:"first"});
      const bytes = rangeBytes;
      await first.close();
      const second = await configurePage(context);
      const before = runtimeRequests;
      await preload(second, "XeLaTeX");
      const progress = await second.evaluate(() => window.setupSteps);
      assert(!progress.some(step => /Preparing system fonts|Downloading|Preparing packages/.test(step)));
      if (image.fontconfig) {
        const fonts = await second.evaluate(profile => window.call("prepareFonts", {
          profile, engine: "XeLaTeX", mainHeader: "", offline: false,
        }), profile);
        assert.equal(fonts.prepared, false, "Rebuilt the shared font index");
      }
      assert.equal(rangeBytes, bytes, "Preload fetched previously cached blocks");
      const edit = {"other.tex": String.raw`\documentclass{article}
\begin{document}\typeout{CACHE-EDIT}Another project.\end{document}`};
      const result = await compile(second, profile, "pdfLaTeX", edit, "other.tex", {stage:"second project"});
      assert.match(result.log, /CACHE-EDIT/);
      assert.equal(rangeBytes, bytes, "Edit re-downloaded TeX blocks");
      assert.equal(runtimeRequests, before, "Second project fetched runtime assets");
      console.log("Second project reused package, font and engine assets without network requests");
      await context.close();
      continue;
    }
    if (process.env.BROWSER_TEX_BEAMER_SMOKE) {
      const page = await configurePage(context);
      await page.evaluate(() => { window.traceBeamer = true; });
      const deck = (count, text) => String.raw`\documentclass[aspectratio=169]{beamer}
\setbeamertemplate{footline}{\insertframenumber/\inserttotalframenumber}
\begin{document}
${Array.from({length:count}, (_, i) => String.raw`\begin{frame}{Slide ${i+1}}${text}\end{frame}`).join("\n")}
\typeout{TOTAL-FRAMES=\inserttotalframenumber}
\end{document}`;
      for (const [count, text, stage] of [[11,"Hello","cold"],[11,"Edited","edit"],[12,"Edited","new frame"]]) {
        const result = await compile(page, profile, "pdfLaTeX", {"main.tex":deck(count,text)}, "main.tex", {stage});
        assert(result.sync);
        if (!result.metrics.passes) assert.match(result.log, /ob-beamer\.fmt/);
        assert.match(result.log, new RegExp("TOTAL-FRAMES=" + count + "\\b"));
        assert.doesNotMatch(result.log, /This is Latexmk/i);
      }
      await context.close();
      continue;
    }
    if (process.env.BROWSER_TEX_ROUTING_SMOKE === "1") {
      const page = await configurePage(context);
      const simple = String.raw`\documentclass{article}
\begin{document}Hello from the browser.\end{document}`;
      const result = await compile(page, profile, "pdfLaTeX", { "main.tex": simple }, "main.tex");
      assert(result.sync, result.log);
      assert(await page.evaluate(() => window.sawTexOutput), "No live compiler output");
      assert.doesNotMatch(result.log, /This is Latexmk/i);
      const refs = simple.replace("Hello from the browser.", String.raw`\section{Example}\label{example}See \ref{example}.`);
      const resolved = await compile(page, profile, "pdfLaTeX", { "main.tex": refs }, "main.tex");
      if (manifest.pdftex) {
        assert(resolved.metrics.passes >= 2);
        assert.doesNotMatch(resolved.log.split(/\nPass \d+\n/).at(-1), /undefined references/);
      } else {
        assert.match(resolved.log, /Run number 2 of rule 'pdflatex'/);
        assert.match(resolved.log, /All targets .*up.to.date/i);
      }
      await context.close();
      continue;
    }
    if (perfEngine) {
      await checkPerformance(context, profile);
      await context.close();
      await rm(compileDirectory, { recursive: true, force: true });
      continue;
    }
    const page = await configurePage(context);
    const cancelledPage = await configurePage(context);
    await assert.rejects(cancelledPage.evaluate((profile) => window.call("warm", { profile }, true), profile), /abort/i);
    await cancelledPage.close();
    const first = rangeBytes;
    ranges = [];
    const result = await compile(page, profile, "pdfLaTeX", article, main, { stage: "cold" });
    assert(result.sync, result.log);
    assert(await page.evaluate(() => window.sawTexOutput), "No live TeX output");
    assert.doesNotMatch(result.log, /This is Latexmk/i, "Simple article should use direct pdfLaTeX");
    const source = await page.evaluate((buildId) => window.call("sync", { buildId, page: 1, x: 155, y: 135 }), result.buildId);
    assert(source?.file.startsWith("paper/"), "SyncTeX did not resolve the nested project source");
    const cold = rangeBytes - first;
    assert(cold > 0 && cold <= image.size, "Cold compile did not use byte ranges");
    const repeated = await compile(page, profile, "pdfLaTeX", article, main, { stage: "identical" });
    assert.equal(repeated.buildId, result.buildId, "An unchanged project was rebuilt");
    assert.equal(rangeBytes - first, cold, "An unchanged project transferred image blocks");
    const before = rangeBytes;
    const previouslyFetched = new Set(ranges);
    ranges = [];
    const edited = { ...article, "paper/chapter.tex": article["paper/chapter.tex"].replace("CHAPTER-A", "CHAPTER-B") };
    const warm = await compile(page, profile, "pdfLaTeX", edited, main,
      { stage: "edited" });
    assert.notEqual(warm.buildId, result.buildId, "An edited project reused a previous PDF");
    assert.match(warm.log, /OVERBRANCH-CHAPTER-B/, "TeX did not read the same-size edit");
    assert(!ranges.some((range) => previouslyFetched.has(range)), "Warm compile transferred a cached image block");
    console.log(`${profile}: ${cold} of ${image.size} image bytes fetched by the cold build`);
    console.log(`${profile}: ${rangeBytes - before} new image bytes fetched by the warm build`);

    const unused = await compile(page, profile, "pdfLaTeX", { ...edited, "paper/notes.tex": "A note outside the document." }, main,
      { stage: "unused file edit" });
    assert.doesNotMatch(unused.log, /Run number \d+ of rule 'pdflatex'/);
    await compile(page, profile, "pdfLaTeX", { ...article, "paper/chapter.tex": String.raw`\undefinedoverbranchcommand` }, main,
      { stage: "syntax error", expectError: true });
    const afterFailure = await page.evaluate((buildId) => window.call("sync", { buildId, page: 1, x: 155, y: 135 }), unused.buildId);
    assert(afterFailure?.file.startsWith("paper/"), "A failed edit discarded SyncTeX for the previous PDF");
    const fixed = await compile(page, profile, "pdfLaTeX", {
      ...edited, "paper/chapter.tex": edited["paper/chapter.tex"].replace("CHAPTER-B", "CHAPTER-C"),
    }, main, { stage: "correction after a syntax error" });
    assert.match(fixed.log, /OVERBRANCH-CHAPTER-C/);

    if (!process.env.BROWSER_TEX_MINIMAL_SMOKE) {
      const fixtures = {
        "pdflatex_newtx.tex": "pdfLaTeX",
        "xelatex_fontspec.tex": "XeLaTeX",
        "lualatex_math.tex": "LuaLaTeX",
        "glos.tex": "pdfLaTeX",
        "mint.tex": "pdfLaTeX",
        "deck.tex": "XeLaTeX",
      };
      for (const [name, engine] of Object.entries(fixtures)) {
        let source = await readFile(resolve(smoke, name), "utf8");
        if (name === "xelatex_fontspec.tex") {
          source = source.replaceAll("Times New Roman", "Tinos").replaceAll("Arial", "Arimo");
        }
        const sources = { [name]: source };
        await compile(page, profile, engine, sources, name);
      }
      const font = await readFile(resolve("backend/templates/resume/63abf6ac1637a200a47e0c87/Fonts/EBGaramond-Regular.otf"));
      await compile(page, profile, "XeLaTeX", {
        [main]: String.raw`\documentclass{article}
\usepackage{fontspec}
\setmainfont{EBGaramond-Regular.otf}[Path=fonts/]
\begin{document}Project font asset.\end{document}`,
        "paper/fonts/EBGaramond-Regular.otf": [...font],
      }, main);
      await checkBibliography(page, profile);
    }

    await page.evaluate((profile) => window.call("prepare", { profile }), profile);
    await context.setOffline(true);
    const prepared = rangeBytes;
    await compile(page, profile, "pdfLaTeX", article, main, { stage: "offline recovery", offline: true });
    assert.equal(rangeBytes, prepared, "Offline compile requested image blocks");
    assert.equal(await page.evaluate(async (profile) => (await window.call("export", { profile })).size, profile), image.size);
    await context.close();
    await rm(compileDirectory, { recursive: true, force: true });

    const importDirectory = resolve(storage, `${profile}-import`);
    context = await chromium.launchPersistentContext(importDirectory, browserOptions);
    const importing = await configurePage(context);
    await importing.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      document.body.append(input);
    });
    await importing.locator("input").setInputFiles(resolve(artifacts, image.file));
    await importing.evaluate((profile) => window.call("import", {
      profile, file: document.querySelector("input").files[0],
    }), profile);
    const importedBytes = rangeBytes;
    await importing.evaluate((profile) => window.call("warm", { profile }), profile);
    await compile(importing, profile, "pdfLaTeX", article, main, { stage: "imported" });
    assert.equal(rangeBytes, importedBytes, "Imported environment redownloaded its image");
    await context.close();
    await rm(importDirectory, { recursive: true, force: true });
  }
} finally {
  await context?.close();
  server.close();
  await rm(storage, { recursive: true, force: true });
}
