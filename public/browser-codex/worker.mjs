import {loadModels} from "./models.mjs";
import {generate} from "./generate.mjs";
import {proxyHash, login, install, startProxy} from "./runtime.mjs";
import {hasSession, restore, save} from "./vault.mjs";

let vm, request, user, generation, setupLabel;
let relayState = "idle";
const sessionModels = [];
const sockets = new Map();
const NativeSocket = self.WebSocket;

// Wisp waits for the server's initial credit. Authenticate before that handshake.
// This replacement is scoped to this dedicated worker, never the editor window.
function configureRelay(endpoint) {
  self.WebSocket = class extends NativeSocket {
    constructor(url) {
      if (String(url) !== endpoint) throw new Error("Invalid relay");
      super(url);
      relayState = "opening";
      this.addEventListener("message", () => { relayState = "connected"; }, {once:true});
      const id = crypto.randomUUID();
      sockets.set(id, this);
      this.addEventListener("open", () => postMessage({type:"ticket", id}));
      this.addEventListener("close", event => {
        sockets.delete(id);
        if (relayState === "opening") relayState = event.code === 1008 ? "denied" : "unavailable";
      });
    }
  };
}

function setup(step, label, loaded = 0, total = 0) {
  setupLabel = label;
  postMessage({type:"setup", step, label, loaded, total});
}

async function asset(name) {
  const response = await fetch("./runtime/" + name + (name === "proxy" ? "?v="+proxyHash : ""), {cache:"force-cache"});
  if (!response.ok) throw new Error("Missing runtime");
  return response;
}

async function boot(relay) {
  setup(1, "Loading the browser runtime");
  const connector = asset("proxy");
  connector.catch(()=>{}); // awaited by install after the kernel starts
  const uk = await import("./runtime/sdk/web.mjs");
  const allowed = new Set(["auth.openai.com", "chatgpt.com"]);
  const net = relay ? uk.policyBackend(uk.wispBackend(relay),
    ({transport,name,port}) => transport === "tcp" && port === 443 && allowed.has(name),
    {connectByName:true}) : undefined;
  setup(1, "Starting Linux in this browser");
  vm = await uk.createKernel({memoryMiB:512, net, log:()=>{}});
  await install(vm, async name => {
    if (name === "roots.pem") {
      setup(1, "Loading trusted certificates");
      return new Uint8Array(await (await asset(name)).arrayBuffer());
    }
    const label = "Loading the ChatGPT connector";
    setup(2, label);
    const response = await connector;
    const total = response.headers.has("content-encoding") ? 0 : Number(response.headers.get("content-length"));
    let loaded = 0, next = 0;
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        loaded += chunk.byteLength;
        if (performance.now() >= next) {
          setup(2, label, loaded, total);
          next = performance.now()+100;
        }
        controller.enqueue(chunk);
      }
    }));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    setup(2, label, loaded, loaded);
    setup(2, "Verifying and installing the connector");
    return bytes;
  });
}

let retryLogin;
async function authorize() {
  for (;;) {
    setup(4, "Requesting an OpenAI sign-in code");
    try {
      await login(request, prompt => {
        setupLabel = "Waiting for OpenAI approval";
        postMessage({type:"verify", ...prompt});
      });
      return;
    } catch (error) {
      const reason = error.message === "Device code expired" ? "expired" :
        error.message === "Login failed" ? "rejected" : "unavailable";
      postMessage({type:"loginRetry",reason});
      await new Promise(resolve => { retryLogin = resolve; });
      retryLogin = undefined;
    }
  }
}

async function connect(data) {
  user = data.user;
  const relay = new URL("/ws/codex-relay", data.backend);
  relay.protocol = relay.protocol === "https:" ? "wss:" : "ws:";
  configureRelay(relay.href);
  const resume = !data.fresh && (data.resume || await hasSession(user).catch(()=>false));
  await boot(relay.href);
  if (resume) {
    setup(3, "Restoring your saved session");
    if (!await restore(user, vm, sessionModels)) throw new Error("Reconnect");
  }
  setup(3, "Starting the local ChatGPT connection");
  request = await startProxy(vm);
  if (!resume) {
    await authorize();
    // Save the approved login even if the tab closes during model discovery.
    await save(user,vm).catch(()=>{});
  }
  const result = await loadModels(request, sessionModels, ids => save(user,vm,ids), attempt =>
    setup(5, attempt ? "Retrying model list (" + attempt + "/2)" : "Loading available models"));
  if (!result.cached) sessionModels.splice(0,sessionModels.length,...result.models);
  postMessage({type:"ready",...result});
}

onmessage = async ({data}) => {
  try {
    if (data.type === "ticket") {
      const socket = sockets.get(data.id);
      sockets.delete(data.id);
      if (socket?.readyState === NativeSocket.OPEN) socket.send(data.ticket);
    } else if (data.type === "retryLogin") {
      retryLogin?.();
    } else if (data.type === "smoke") {
      await boot(null);
      setup(3, "Starting the local ChatGPT connection");
      request = await startProxy(vm);
      const denied = await vm.fetch("http://127.0.0.1:9879/v1/responses",{method:"POST",body:"{}"});
      const state = await request("/admin/auth/status");
      if (![401,403].includes(denied.status) || !state.ok || (await state.json()).status !== "idle") throw new Error();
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
      try {
        const result = await generate(request, data, controller.signal, (stage,count) => {
          postMessage({type:"progress",id:data.id,stage,count});
        });
        postMessage({type:"result",id:data.id,...result});
      } finally {
        generation = null;
        void save(user,vm,sessionModels).catch(()=>{});
      }
    }
  } catch (error) {
    vm?.stop();
    // Only send known diagnostic strings. Never expose provider payloads or login codes.
    const detail = ["Invalid proxy binary","Missing runtime","Proxy did not start"].includes(error.message) ? error.message : undefined;
    postMessage({type:"failed",stage:setupLabel,relayState,detail,modelStatus:error.modelStatus,busy:error.message === "Another tab"});
    close();
  }
};
