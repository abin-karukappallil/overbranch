import {login, install, startProxy, env} from "./runtime.mjs";
import {readCompletion} from "./completion.mjs";
import {restore, save} from "./vault.mjs";

let vm, request, user, generation;
const sockets = new Map();
const NativeSocket = self.WebSocket;

// Wisp waits for the server's initial credit. Authenticate before that handshake.
// This replacement is scoped to this dedicated worker, never the editor window.
function configureRelay(endpoint) {
  self.WebSocket = class extends NativeSocket {
    constructor(url) {
      if (String(url) !== endpoint) throw new Error("Invalid relay");
      super(url);
      const id = crypto.randomUUID();
      sockets.set(id, this);
      this.addEventListener("open", () => postMessage({type:"ticket", id}));
      this.addEventListener("close", () => sockets.delete(id));
    }
  };
}

async function asset(name) {
  const response = await fetch("./runtime/" + name, {cache:"force-cache"});
  if (!response.ok) throw new Error("Missing runtime");
  return response;
}

async function boot(relay, withCli) {
  const uk = await import("./runtime/sdk/web.mjs");
  const allowed = new Set(["auth.openai.com", "chatgpt.com"]);
  const net = relay ? uk.policyBackend(uk.wispBackend(relay),
    ({transport,name,port}) => transport === "tcp" && port === 443 && allowed.has(name),
    {connectByName:true}) : undefined;
  vm = await uk.createKernel({memoryMiB:1024, net, log:()=>{}});
  await install(vm, async name => {
    if (name !== "codex") return new Uint8Array(await (await asset(name)).arrayBuffer());
    const parts = await Promise.all(["cli-00","cli-01"].map(async file => (await asset(file)).blob()));
    const stream = new Blob(parts).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }, withCli);
}

async function connect(data) {
  user = data.user;
  const relay = new URL("/ws/codex-relay", data.backend);
  relay.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
  configureRelay(relay.href);
  await boot(relay.href, !data.resume);
  if (data.resume) {
    if (!await restore(user, vm)) throw new Error("Reconnect");
  } else {
    await login(vm, prompt => postMessage({type:"verify", ...prompt}));
  }
  request = await startProxy(vm);
  const models = await request("/v1/models");
  if (!models.ok) throw new Error("Models unavailable");
  const ids = (await models.json()).data.map(m=>m.id).filter(Boolean);
  if (!ids.length) throw new Error("No models");
  const remembered = await save(user, vm).then(()=>true,()=>false);
  postMessage({type:"ready",models:ids,remembered});
}

onmessage = async ({data}) => {
  try {
    if (data.type === "ticket") {
      const socket = sockets.get(data.id);
      sockets.delete(data.id);
      if (socket?.readyState === NativeSocket.OPEN) socket.send(data.ticket);
    } else if (data.type === "smoke") {
      await boot(null, true);
      request = await startProxy(vm);
      const denied = await vm.fetch("http://localhost:9879/v1/chat/completions",{method:"POST",body:"{}"});
      const help = await vm.exec("/tmp/codex",["login","--help"],{env});
      if (![401,403].includes(denied.status) || !help.stdout.includes("--device-auth")) throw new Error();
      postMessage({type:"passed"});
      vm.stop();
    } else if (data.type === "connect" && !vm) {
      await navigator.locks.request("ob-codex-"+data.user, {ifAvailable:true}, async lock => {
        if (!lock) throw new Error("Another tab");
        await connect(data);
        await new Promise(()=>{}); // Release the account lock when this worker terminates.
      });
    } else if (data.type === "cancel") {
      if (generation?.id === data.id) generation.controller.abort();
    } else if (data.type === "generate") {
      if (!request || generation) {
        postMessage({type:"result",id:data.id,status:409});
        return;
      }
      const controller = new AbortController();
      generation = {id:data.id,controller};
      let deadline;
      let timedOut = false;
      function armTimeout() {
        clearTimeout(deadline);
        deadline = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, 60000);
      }
      try {
        armTimeout();
        postMessage({type:"progress",id:data.id,stage:"sending"});
        const response = await request("/v1/chat/completions", {method:"POST", signal:controller.signal,
          body:JSON.stringify({model:data.model,messages:data.messages,stream:true})});
        if (!response.ok) {
          void response.body?.cancel().catch(()=>{});
          postMessage({type:"result",id:data.id,status:response.status});
          return;
        }
        armTimeout();
        postMessage({type:"progress",id:data.id,stage:"connected"});
        let nextUpdate = 0;
        const content = await readCompletion(response, count => {
          armTimeout();
          if (performance.now() >= nextUpdate) {
            postMessage({type:"progress",id:data.id,stage:"receiving",count});
            nextUpdate = performance.now()+500;
          }
        });
        postMessage({type:"result",id:data.id,content});
        void save(user,vm).catch(()=>{});
      } catch {
        postMessage({type:"result",id:data.id,status:timedOut ? 504 : controller.signal.aborted ? 499 : 502});
      } finally {
        clearTimeout(deadline);
        generation = null;
      }
    }
  } catch (error) {
    vm?.stop();
    postMessage({type:"failed",stage:data.type,busy:error.message === "Another tab"});
    close();
  }
};
