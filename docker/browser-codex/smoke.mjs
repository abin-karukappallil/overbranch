import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {gunzipSync} from "node:zlib";
import {createKernel} from "unkernel/node";
import {install, startProxy, env} from "../../public/browser-codex/runtime.mjs";

const dir = process.argv[2] || "public/browser-codex/runtime";
const vm = await createKernel({memoryMiB:1024, log:()=>{}});
try {
  await install(vm, async name => {
    if (name !== "codex") return readFile(dir + "/" + name);
    const parts = await Promise.all(["cli-00","cli-01"].map(part => readFile(dir + "/" + part)));
    return gunzipSync(Buffer.concat(parts));
  });
  const request = await startProxy(vm);
  assert.equal((await request("/health")).status, 200);
  const denied = await vm.fetch("http://localhost:9879/v1/chat/completions", {method:"POST", body:"{}"});
  assert.ok([401,403].includes(denied.status), String(denied.status));
  console.log("Proxy healthy, unauthenticated model access rejected");
  const help = await vm.exec("/tmp/codex", ["login","--help"], {env});
  assert.equal(help.exitCode, 0, help.stderr);
  assert.match(help.stdout, /--device-auth/);
  console.log("Codex supports device login");
} finally {
  vm.stop();
}
