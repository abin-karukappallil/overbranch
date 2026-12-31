import {chromium} from "playwright";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import assert from "node:assert/strict";
const dir = process.argv[2] || "public/browser-codex/runtime";
let checkingResume = false;
const resumeDownloads = [];
const server = createServer(async ({url},res)=>{
  url = url.split("?")[0];
  if (checkingResume && url.includes("/runtime/")) {
    resumeDownloads.push(url);
    if (url.endsWith("/sdk/web.mjs")) {
      res.setHeader("Content-Type","text/javascript");
      res.setHeader("Cache-Control","no-store");
      return res.end(`
        export const policyBackend = () => null, wispBackend = () => null;
        export function createKernel() {
          let saved, attempts=0;
          return {
            exec:async (cmd,args,opts) => {
              if (cmd === "cat") return {exitCode:0,stdout:saved};
              if (args.join(" ").includes("auth.json")) saved = opts.input;
              return {exitCode:0};
            },
            spawn:async () => ({stdout:new ReadableStream(),stderr:new ReadableStream()}),
            fetch:async url => {
              if (url.endsWith("/health")) return Response.json({});
              if (url.endsWith("/admin/auth/start")) {
                attempts++;
                return Response.json({status:"pending",userCode:"fixture",verificationUrl:"https://auth.openai.com/codex/device",retryAfterSeconds:1});
              }
              if (url.endsWith("/admin/auth/status")) {
                if (attempts === 1) return Response.json({status:"expired"});
                saved = new TextEncoder().encode("synthetic");
                return Response.json({status:"authenticated"});
              }
              if (new TextDecoder().decode(saved) !== "synthetic") throw new Error("Wrong credentials");
              saved = new TextEncoder().encode("rotated");
              return Response.json({data:[{id:"test"}]});
            }
          };
        }`);
    }
  }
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
  page.on("console", msg => { if (msg.text().startsWith("Setup step ")) console.log(msg.text()); });
  await page.goto("http://127.0.0.1:" + server.address().port);
  await page.evaluate(async () => {
    const {save,restore,forget,hasSession} = await import("/browser-codex/vault.mjs");
    const vm = {exec: async (command, args, options) => {
      if (command === "cat") return {exitCode:0,stdout:new TextEncoder().encode("synthetic")};
      if (new TextDecoder().decode(options.input) !== "synthetic") throw new Error("Wrong data");
      return {exitCode:0};
    }};
    await save("a",vm,["account-a"]);
    if (!await hasSession("a") || await hasSession("b")) throw new Error("Wrong saved account");
    const models = [];
    if (await restore("b",vm,models) || !await restore("a",vm,models) || models.join() !== "account-a")
      throw new Error("Account isolation");
    await forget("a");
    if (await hasSession("a") || await restore("a",vm)) throw new Error("Disconnect failed");
    await save("a",vm);
    const fresh = [];
    if (!await restore("a",vm,fresh) || fresh.length) throw new Error("Reused old account models");
    await forget("a");
  });
  checkingResume = true;
  await page.evaluate(async () => {
    const {save,forget,restore} = await import("/browser-codex/vault.mjs");
    await save("resume-test",{exec:async()=>({exitCode:0,stdout:new TextEncoder().encode("synthetic")})});
    const worker = new Worker("/browser-codex/worker.mjs",{type:"module"});
    try {
      await new Promise((resolve,reject)=>{
        worker.onmessage = ({data})=>{
          if (data.type === "ready" && data.remembered) resolve();
          else if (data.type !== "setup") reject(new Error(data.type));
        };
        worker.onerror = event => reject(new Error(event.message));
        setTimeout(()=>reject(new Error("Restore timed out")),60000);
        worker.postMessage({type:"connect",user:"resume-test",backend:location.origin});
      });
      const models = [];
      const restored = await restore("resume-test",{exec:async(cmd,args,opts)=>{
        if (new TextDecoder().decode(opts.input) !== "rotated") throw new Error("Old token persisted");
        return {exitCode:0};
      }},models);
      if (!restored || models.join() !== "test") throw new Error("Missing saved catalog");
    } finally {
      worker.terminate();
      await forget("resume-test");
    }
  });
  await page.evaluate(async () => {
    const {forget,hasSession} = await import("/browser-codex/vault.mjs");
    const worker = new Worker("/browser-codex/worker.mjs",{type:"module"});
    let prompts=0, starts=0;
    try {
      await new Promise((resolve,reject)=>{
        worker.onmessage = ({data})=>{
          if (data.type === "setup" && data.label.startsWith("Starting Linux")) starts++;
          if (data.type === "verify") prompts++;
          if (data.type === "loginRetry") {
            if (prompts !== 1 || data.reason !== "expired") return reject(new Error("Unexpected sign-in failure"));
            worker.postMessage({type:"retryLogin"});
          }
          if (data.type === "ready") resolve();
          if (data.type === "failed") reject(new Error(data.stage));
        };
        worker.onerror = event => reject(new Error(event.message));
        setTimeout(()=>reject(new Error("Retry timed out")),60000);
        worker.postMessage({type:"connect",user:"retry-test",backend:location.origin});
      });
      if (starts !== 1 || prompts !== 2 || !await hasSession("retry-test")) throw new Error("Incorrect warm retry");
    } finally {
      worker.terminate();
      await forget("retry-test");
    }
  });
  console.log("Expired code retried without restarting Linux (simulated kernel)");
  checkingResume = false;
  assert.ok(resumeDownloads.some(path=>path.endsWith("/proxy")));
  assert.ok(!resumeDownloads.some(path=>path.includes("/cli-")));
  console.log("Encrypted session restored without CLI downloads (simulated kernel)");
  if (!process.env.RESUME_ONLY) {
    const result = await page.evaluate(device=>new Promise((resolve,reject)=>{
      const worker = new Worker("/browser-codex/worker.mjs",{type:"module"});
      const completed = new Set();
      let lastStep = 0, lastLabel = "", loaded = 0, timer;
      function resetTimeout() {
        clearTimeout(timer);
        timer = setTimeout(()=>reject(new Error("Worker stalled at step " + lastStep)),180000);
      }
      worker.onmessage = async e=>{
        if (e.data.type === "setup") {
          const d = e.data;
          resetTimeout();
          if (!d.loaded || d.loaded === d.total) console.log("Setup step "+d.step+" "+d.label+" "+d.loaded);
          if (!d.label || d.step < lastStep || (d.label === lastLabel && d.loaded && d.loaded < loaded))
            return reject(new Error("Invalid setup progress"));
          if (d.total && d.loaded === d.total) completed.add(d.step);
          lastLabel = d.label;
          lastStep = d.step;
          loaded = d.loaded;
          return;
        }
        if (e.data.type === "loginRetry") return reject(new Error("Device sign-in "+e.data.reason));
        if (e.data.type === "failed") return reject(new Error([e.data.stage,e.data.relayState,e.data.detail].join(" / ")));
        if(e.data.type==="ticket"){
          const {ticket}=await (await fetch("http://127.0.0.1:43128/api/codex/ticket",{method:"POST"})).json();
          worker.postMessage({...e.data,ticket});
        } else if (!completed.has(2) || lastStep < 3) reject(new Error("Missing setup downloads: "+e.data.type));
        else resolve(e.data.type);
      };
      worker.onerror = e=>reject(new Error(e.message));
      resetTimeout();
      worker.postMessage(device ? {type:"connect",user:"test",backend:"http://127.0.0.1:43128"} : {type:"smoke"});
    }), Boolean(process.env.DEVICE_TEST));
    assert.equal(result,process.env.DEVICE_TEST ? "verify" : "passed");
    console.log("Chromium worker smoke passed");
  }
} finally {
  server.close();
  await browser.close();
}
