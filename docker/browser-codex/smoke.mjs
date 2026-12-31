import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createKernel} from "unkernel/node";
import {install, startProxy} from "../../public/browser-codex/runtime.mjs";

const dir = process.argv[2] || "public/browser-codex/runtime";
const vm = await createKernel({memoryMiB:512, log:()=>{}});
try {
  await install(vm, name => readFile(dir + "/" + name));
  const request = await startProxy(vm);
  const denied = await vm.fetch("http://127.0.0.1:9879/v1/responses", {method:"POST", body:"{}"});
  assert.ok([401,403].includes(denied.status), String(denied.status));
  console.log("Proxy healthy, unauthenticated model access rejected");
  assert.equal((await (await request("/admin/auth/status")).json()).status,"idle");
  console.log("Local device sign-in available");
} finally {
  vm.stop();
}
