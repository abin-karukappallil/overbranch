// One isolated worker per build. Reset pdfTeX between passes while keeping
// its package files and generated references in the same memory filesystem.


const tree = "/texlive/texmf-dist";
const output = "/work";
const job = "overbranch";
const decoder = new TextDecoder();
const auxiliary = ["aux", "toc", "lof", "lot", "out", "nav", "snm"];
const env = {
  TEXMFDIST: tree, TEXMFVAR: tree + "/texmf-var", TEXMFCNF: tree + "/web2c",
  texmf_casefold_search: "0", TEXINPUTS: ".:/flat", TFMFONTS: "/flat", T1FONTS: "/flat", VFFONTS: "/flat",
  TEXFONTMAPS: "/flat", ENCFONTS: "/flat", TEXLIVE_REMOTE_ENDPOINT: "",
};

async function unpack(bundle) {
  const stream = bundle.stream().pipeThrough(new DecompressionStream("gzip"));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const split = raw.indexOf(10);
  const index = JSON.parse(decoder.decode(raw.subarray(0, split)));
  let offset = split + 1;
  const files = new Map();
  for (const [path, length] of index) {
    // Direct filename lookup avoids a recursive Kpathsea walk for every font.
    const name = path.includes("/tex/") || path.includes("/fonts/")
      ? "/flat/" + path.split("/").pop() : path;
    if (!files.has(name)) files.set(name, raw.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== raw.length) throw Error("Invalid pdfTeX file index.");
  return files;
}

function sameFiles(a, b) {
  return auxiliary.every(ext => {
    const left = a[ext], right = b[ext];
    return left === right || (left && right && left.length === right.length && left.every((v,i) => v === right[i]));
  });
}

async function build({ glue, wasm, bundle, main, files, previous }) {
  const url = URL.createObjectURL(new Blob([glue], { type: "text/javascript" }));
  try {
    importScripts(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const [module, system] = await Promise.all([wasm.arrayBuffer().then(bytes => WebAssembly.compile(bytes)), unpack(bundle)]);
  const inputs = await Promise.all(files.map(async file => [file.path, new Uint8Array(await file.data.arrayBuffer())]));
  let state = previous || {};
  let log = "";
  let last = -Infinity;
  let messages = "";
  const print = line => {
    messages = (messages + line + "\n").slice(-131072);
    if (performance.now() - last > 750 && line.trim()) {
      postMessage({ progress: "TeX › " + line.slice(0, 150) });
      last = performance.now();
    }
  };
  const runtime = await busytex({
    noInitialRun: true, thisProgram: "/bin/busytex", print, printErr: print,
    preRun: [m => Object.assign(m.ENV, env)],
    instantiateWasm(imports, ready) {
      const instance = new WebAssembly.Instance(module, imports);
      ready(instance, module);
      return instance.exports;
    },
  });
  const { FS } = runtime;
  const dirs = new Set();
  function write(path, bytes) {
    const dir = path.slice(0, path.lastIndexOf("/"));
    if (!dirs.has(dir)) {
      FS.mkdirTree(dir);
      dirs.add(dir);
    }
    FS.writeFile(path, bytes);
  }
  // Populate only files actually opened by this pass. The pinned Emscripten
  // MEMFS caches the returned nodes for subsequent opens.
  const flat = FS.mkdir("/flat");
  const ops = flat.node_ops;
  flat.node_ops = {
    ...ops,
    lookup(parent, name) {
      const contents = system.get("/flat/" + name);
      if (!contents) return ops.lookup(parent, name);
      const node = ops.mknod(parent, name, 0o100444, 0);
      node.contents = contents.slice();
      node.usedBytes = contents.length;
      return node;
    },
  };
  for (const [path, bytes] of system) if (!path.startsWith("/flat/")) write(path, bytes);
  for (const [path, bytes] of inputs) write(output + "/" + path, bytes);
  const cwd = output + "/" + main.slice(0, main.lastIndexOf("/") + 1);
  FS.chdir(cwd);
  for (const ext of auxiliary) if (state[ext]) FS.writeFile(job + "." + ext, state[ext]);
  // BusyTeX uses the first 64 MiB for initialized globals. Reuse the
  // instance so large multi-pass builds never need multiple WebAssembly heaps.
  const initial = runtime.HEAPU8.slice(0, 64 * 1024 * 1024);
  const standardStreams = new Set(FS.streams.filter(Boolean));
  const limit = /\\documentclass(?:\s*\[[^\]]*\])?\s*\{beamer\}/.test(
    decoder.decode(inputs.find(([path]) => path === main)[1])) ? 3 : 2;
  for (let pass = 1; pass <= limit; pass++) {
    postMessage({ progress: `WebAssembly pdfLaTeX · pass ${pass}…` });
    messages = "";
    last = -Infinity;
    if (pass > 1) {
      runtime.HEAPU8.fill(0, initial.length);
      runtime.HEAPU8.set(initial);
      FS.chdir(cwd);
      for (const ext of ["pdf", "synctex.gz"]) {
        const path = job + "." + ext;
        if (FS.analyzePath(path).exists) FS.unlink(path);
      }
    }
    const code = runtime.callMain(["pdflatex", "-no-shell-escape", "-synctex=1", "-interaction=nonstopmode",
      "-file-line-error", "-jobname=" + job, "--fmt", tree + "/texmf-var/web2c/pdftex/pdflatex.fmt",
      "./" + main.split("/").pop()]);
    runtime._flush_streams();
    for (const stream of FS.streams) if (stream && !standardStreams.has(stream)) FS.close(stream);
    log = (log + "\nPass " + pass + "\n" + messages).slice(-131072);
    if (/Emergency stop|Fatal error|No pages of output|File [\x60'][^'\n]+' not found/i.test(messages) ||
        (code !== 0 && (code !== 1 || !/Output written on .*\.pdf/i.test(messages)))) {
      throw Error(messages.slice(-800));
    }
    if (code !== 0) postMessage({ progress: "PDF generated with recoverable errors. See TeX output." });
    const next = {};
    for (const ext of auxiliary) {
      const name = job + "." + ext;
      if (FS.analyzePath(name).exists) next[ext] = FS.readFile(name);
    }
    const another = /rerun to get|label\(s\) may have changed|rerun LaTeX/i.test(messages);
    if (pass === limit || sameFiles(state, next) || (!another && !previous && pass === 1 &&
        !next.toc && !next.lof && !next.lot && !next.out && !next.nav && !next.snm && !/undefined references|undefined citations/i.test(messages))) {
      const pending = another || (pass === limit && !sameFiles(state, next));
      if (pending) postMessage({ progress: "References changed. Compile again to refresh page numbers." });
      const pdf = FS.readFile(job + ".pdf");
      const sync = FS.readFile(job + ".synctex.gz");
      if (decoder.decode(pdf.subarray(0,5)) !== "%PDF-" || !sync.length) throw Error("Missing PDF or SyncTeX data.");
      postMessage({ pdf, sync, log, state: next, pass, pending }, [pdf.buffer, sync.buffer]);
      return;
    }
    state = next;
  }
  throw Error("References did not stabilize.");
}

self.onmessage = event => build(event.data).catch(error => postMessage({ error: error.message }));
