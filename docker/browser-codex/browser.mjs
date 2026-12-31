import {chromium} from "playwright";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import assert from "node:assert/strict";
const dir = process.argv[2] || "public/browser-codex/runtime";
const server = createServer(async ({url},res)=>{
  if (url === "/") return res.end("<html></html>");
  if (!/^\/browser-(tex|codex)\/[a-z0-9./_-]+$/i.test(url) || url.includes("..")) return res.writeHead(404).end();
  try {
    const bytes = await readFile(url.startsWith("/browser-codex/runtime/") ?
      dir + url.slice("/browser-codex/runtime".length) : "public" + url);
    res.setHeader("Content-Type",url.endsWith(".mjs")?"text/javascript":url.endsWith(".wasm")?"application/wasm":"application/octet-stream");
    res.end(bytes);
  } catch { res.writeHead(404).end(); }
});
const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
try {
  await new Promise(resolve=>server.listen(process.env.DEVICE_TEST ? 43127 : 0,"127.0.0.1",resolve));
  const page = await browser.newPage();
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.evaluate(async () => {
    const {save,restore,forget} = await import("/browser-codex/vault.mjs");
    const vm = {exec: async (command, args, options) => {
      if (command === "cat") return {exitCode:0,stdout:new TextEncoder().encode("synthetic")};
      if (new TextDecoder().decode(options.input) !== "synthetic") throw new Error("Wrong data");
      return {exitCode:0};
    }};
    await save("a",vm);
    if (await restore("b",vm) || !await restore("a",vm)) throw new Error("Account isolation");
    await forget("a");
    if (await restore("a",vm)) throw new Error("Disconnect failed");
  });
  const result = await page.evaluate(device=>new Promise((resolve,reject)=>{
    const worker = new Worker("/browser-codex/worker.mjs",{type:"module"});
    worker.onmessage = async e=>{
      if(e.data.type==="ticket"){
        const {ticket}=await (await fetch("http://127.0.0.1:43128/api/codex/ticket",{method:"POST"})).json();
        worker.postMessage({...e.data,ticket});
      } else resolve(e.data.type);
    };
    worker.onerror = e=>reject(new Error(e.message));
    setTimeout(()=>reject(new Error("Worker timeout")),120000);
    worker.postMessage(device ? {type:"connect",user:"test",backend:"http://127.0.0.1:43128"} : {type:"smoke"});
  }), Boolean(process.env.DEVICE_TEST));
  assert.equal(result,process.env.DEVICE_TEST ? "verify" : "passed");
  console.log("Chromium worker smoke passed");
} finally {
  server.close();
  await browser.close();
}
