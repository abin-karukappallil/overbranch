// Test only the device challenge. Never print a code or wait for approval.
import {createKernel, directBackend, policyBackend} from "unkernel/node";
import {readFile} from "node:fs/promises";
import {gunzipSync} from "node:zlib";
import {install, login} from "../../public/browser-codex/runtime.mjs";

const dir = process.argv[2] || "public/browser-codex/runtime";
const net = policyBackend(directBackend(), ({transport, name, port}) =>
  transport === "tcp" && port === 443 && name === "auth.openai.com",
  {connectByName:true});
const vm = await createKernel({memoryMiB:1024, net, log:()=>{}});
try {
  await install(vm, async name => {
    if (name !== "codex") return readFile(dir + "/" + name);
    const parts = await Promise.all(["cli-00","cli-01"].map(part => readFile(dir + "/" + part)));
    return gunzipSync(Buffer.concat(parts));
  });
  const challenge = Promise.withResolvers();
  const timeout = setTimeout(()=>challenge.reject(new Error("Device challenge timed out")),45000);
  try {
    await Promise.race([challenge.promise,login(vm,()=>challenge.resolve()).then(()=>{
      throw new Error("No verification prompt");
    })]);
    console.log("Received a device challenge. Stopping before authorization.");
  } finally { clearTimeout(timeout); }
} finally { vm.stop(); }
