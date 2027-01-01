"use client";

import {useEffect, useRef, useState} from "react";
import {toast} from "sonner";
import {authFetch} from "@/lib/api-client";
import {defaultChatGPTModel} from "../../public/browser-codex/models.mjs";
import {forget, hasSession} from "../../public/browser-codex/vault.mjs";

type Status = "offline" | "starting" | "verify" | "retryLogin" | "ready" | "failed";
const browserHint = "To connect ChatGPT, open Overbranch in the latest version of Chrome, Edge, or another Chromium-based browser.";
const runtimeFailure = "ChatGPT couldn’t start in this browser. " + browserHint;
const initialSetup = {step:1, label:"Preparing this browser", loaded:0, total:0};
type Challenge = {code:string; url:string};
export type SearchResult = {searched:boolean; sources:{url:string;title:string}[]};
type Reply = {id:string; payload:{input:unknown[]; instructions?:string}};

function setupFailure(data:{busy?:boolean;stage?:string;relayState?:string;detail?:string;modelStatus?:number}) {
  if (data.busy) return "ChatGPT is active in another tab. Close it and retry.";
  if (data.modelStatus === 401) return "ChatGPT rejected the session after a refresh. Choose Sign in again.";
  if (data.modelStatus === 403) return "ChatGPT denied access to the model list. Check your account’s Codex access and workspace permissions.";
  if (data.modelStatus === 429) return "ChatGPT is rate limiting model requests. Wait a moment before retrying.";
  if (data.modelStatus === 204) return "ChatGPT returned no selectable models for this account.";
  if (data.relayState === "denied") return "The relay rejected the connection. Check your Overbranch session and allowed origin.";
  if (data.relayState === "unavailable") return "The ChatGPT relay could not open. Check the WebSocket route /ws/codex-relay.";
  if (data.stage === "Restoring your saved session") return "Your saved ChatGPT session could not be restored. Sign in again.";
  if (data.modelStatus) return "Could not load ChatGPT models (HTTP " + data.modelStatus + "). Retry the connection.";
  const stage = data.stage || "Starting ChatGPT";
  if (data.detail === "Missing runtime") return stage + " failed. The browser runtime files are missing or unavailable.";
  if (data.stage === "Requesting an OpenAI sign-in code" && data.relayState === "connected")
    return "The relay connected, but Codex could not get an OpenAI sign-in code. Retry in a moment.";
  if (stage === "Loading the browser runtime" || stage === "Starting Linux in this browser") return runtimeFailure;
  return stage + " failed" + (data.detail ? " ("+data.detail+")" : "") + ". Please retry.";
}

export function useBrowserCodex(user:string | undefined, backend:string, select:(model:string)=>void) {
  const [enabled,setEnabled] = useState(false);
  const [status,setStatus] = useState<Status>("offline");
  const [setup,setSetup] = useState(initialSetup);
  const [challenge,setChallenge] = useState<Challenge>();
  const [models,setModels] = useState<string[]>([]);
  const [notice,setNotice] = useState("");
  const clearing = useRef<Promise<void> | null>(null);
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<string,{
    finish:(response?:string,status?:number)=>void;
    progress:(message:string, count?:number)=>void;
    search?:SearchResult;
  }>());
  const setupTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  function stop() {
    clearTimeout(setupTimeout.current);
    worker.current?.terminate();
    worker.current = null;
    pending.current.forEach(call=>call.finish(undefined,503));
    pending.current.clear();
  }

  function connect(resume = false, fresh = false) {
    if (!user) return;
    stop();
    setChallenge(undefined);
    setNotice("");
    setSetup(initialSetup);
    setStatus("starting");
    function fail(message:string) {
      clearTimeout(setupTimeout.current);
      stop();
      setStatus("failed");
      setNotice(message);
      setChallenge(undefined);
      toast.error(message);
    }
    if (!window.isSecureContext) {
      fail("Open Overbranch over HTTPS or on localhost to connect ChatGPT.");
      return;
    }
    if (!navigator.locks || typeof Worker === "undefined" || typeof WebAssembly === "undefined" || !crypto.randomUUID) {
      fail("This browser lacks a feature ChatGPT needs. " + browserHint);
      return;
    }
    let instance: Worker;
    try {
      instance = new Worker("/browser-codex/worker.mjs",{type:"module"});
    } catch {
      fail(runtimeFailure);
      return;
    }
    worker.current = instance;
    let currentStage = initialSetup.label;
    const expired = () => {
      if (instance === worker.current) fail(currentStage + " timed out. Please retry.");
    };
    setupTimeout.current = setTimeout(expired,180000);
    instance.onerror = () => fail(runtimeFailure);
    instance.onmessage = async ({data})=>{
      if (instance !== worker.current) return;
      if (data.type === "setup") {
        setNotice("");
        clearTimeout(setupTimeout.current);
        setupTimeout.current = setTimeout(expired,180000);
        setChallenge(undefined);
        setStatus("starting");
        currentStage = data.label;
        setSetup(data);
      } else if (data.type === "ticket") {
        try {
          const response = await authFetch(backend+"/api/codex/ticket",{method:"POST"});
          if (!response.ok) throw new Error();
          const {ticket} = await response.json();
          instance.postMessage({type:"ticket",id:data.id,ticket});
        } catch {
          if (worker.current === instance) fail("Relay authorization failed. Check your Overbranch session.");
        }
      } else if (data.type === "loginRetry") {
        clearTimeout(setupTimeout.current);
        setStatus("retryLogin");
        setChallenge(undefined);
        setNotice(data.reason === "expired" ? "Your sign-in code expired. Request another code." :
          data.reason === "rejected" ? "OpenAI did not finish authorizing this session. Check device code login in ChatGPT settings and retry." :
          "Could not reach the device sign-in service. Retry to continue in this browser.");
        setupTimeout.current = setTimeout(expired, 300000);
      } else if (data.type === "verify") {
        clearTimeout(setupTimeout.current);
        setupTimeout.current = setTimeout(expired,960000);
        currentStage = "Waiting for OpenAI approval";
        setSetup({...initialSetup,step:4,label:currentStage});
        setChallenge({code:data.code,url:data.url});
        setStatus("verify");
      } else if (data.type === "ready") {
        clearTimeout(setupTimeout.current);
        setChallenge(undefined);
        setModels(data.models);
        setStatus("ready");
        select("chatgpt:"+defaultChatGPTModel(data.models));
        setNotice([data.cached && "Using this session’s saved model list while ChatGPT’s catalog is unavailable.",
          !data.remembered && "Connected for this tab only."].filter(Boolean).join(" "));
        toast.success("ChatGPT connected");
      } else if (data.type === "progress") {
        const message = data.stage === "retrying" ? "Stream interrupted · Retrying once for a complete reply…" :
          data.stage === "reasoning" ? "ChatGPT is reasoning…" :
          data.stage === "finalizing" ? "Waiting for the completed reply…" :
          data.stage === "searching" ? "Searching the web…" :
          data.stage === "searched" ? "ChatGPT is processing the search results…" :
          data.stage === "sending" ? "Waiting for ChatGPT…" :
          data.count ? `ChatGPT is writing · ${data.count.toLocaleString()} characters this step` :
          "ChatGPT is processing the request…";
        pending.current.get(data.id)?.progress(message, data.count);
      } else if (data.type === "result") {
        const call = pending.current.get(data.id);
        if (call?.search && data.content && data.search?.searched) {
          call.search.searched = true;
          for (const source of data.search.sources) {
            if (!call.search.sources.some(item => item.url === source.url)) call.search.sources.push(source);
          }
        }
        call?.finish(data.content,data.status);
      } else if (data.type === "failed") {
        fail(setupFailure(data));
      }
    };
    const start = () => {
      if (worker.current === instance) instance.postMessage({type:"connect",user,backend,resume,fresh});
    };
    if (clearing.current) void clearing.current.then(start);
    else start();
  }

  useEffect(()=>{
    let active=true;
    setModels([]);
    setEnabled(false);
    setStatus("offline");
    setChallenge(undefined);
    if (user) Promise.all([
      fetch(backend+"/api/codex/config").then(r=>r.json()),
      hasSession(user).catch(()=>false),
    ]).then(([config,saved])=>{
      if (!active || !config.enabled) return;
      setEnabled(true);
      if (saved) {
        select("chatgpt:pending");
        connect(true);
      }
    }).catch(()=>{});
    return ()=>{active=false; stop();};
    // The connection lives for the current account and backend.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[user,backend]);

  function retryLogin() {
    if (status !== "retryLogin" || !worker.current) return;
    setStatus("starting");
    setNotice("");
    worker.current.postMessage({type:"retryLogin"});
  }

  async function disconnect() {
    stop();
    setStatus("offline");
    setChallenge(undefined);
    setModels([]);
    setNotice("");
    if (status === "starting" || status === "verify" || status === "retryLogin") return;
    localStorage.removeItem("ob-codex-connected:" + user);
    if (user) {
      const operation = forget(user).then(()=>{},()=>{toast.error("Could not clear local credentials.");});
      clearing.current = operation;
      await operation;
      if (clearing.current === operation) clearing.current = null;
    }
  }

  async function respond(call:Reply, model:string, project:string, requestId:string,
    signal:AbortSignal, progress:(message:string)=>void, search?:SearchResult) {
    const instance = worker.current;
    if (!instance || !models.includes(model)) throw new Error("Reconnect ChatGPT and select a model.");
    signal.throwIfAborted();
    progress("Sending the request to the browser worker…");
    const content = await new Promise<string>((resolve,reject)=>{
      const cancel = () => {
        instance.postMessage({type:"cancel",id:call.id});
        finish(undefined,504);
      };
      // Bound even streams that send keepalives forever. The worker handles idle connections.
      const timer = setTimeout(cancel, 600_000);
      const started = Date.now();
      let lastMessage = "Waiting for ChatGPT…";
      let lastText = 0;
      const elapsed = setInterval(() => {
        const now = Date.now();
        const idleSeconds = Math.floor((now - lastText) / 1000);
        progress(lastText && idleSeconds >= 10
          ? "Waiting for more text · " + idleSeconds + "s since the last update"
          : lastMessage + " · " + Math.floor((now - started) / 1000) + "s elapsed");
      }, 5000);
      function finish(text?:string,code?:number) {
        clearTimeout(timer);
        clearInterval(elapsed);
        signal.removeEventListener("abort",cancel);
        pending.current.delete(call.id);
        if (text) return resolve(text);
        const errors:Record<number,string> = {
          400:search ? "ChatGPT rejected the request. Try turning off web search." : "ChatGPT rejected the request.",
          401:"ChatGPT sign-in expired. Reconnect in settings.",
          403:"ChatGPT denied this request. Check your account and model access.",
          409:"The ChatGPT worker is busy. Try again in a moment.",
          429:"Codex usage limit reached. Try again later.",
          408:"No data from ChatGPT for 3 minutes. Please retry.",
          524:"ChatGPT did not finish the reply after retrying. Try a smaller edit.",
          502:"ChatGPT couldn’t finish the reply. Try a smaller request or reconnect ChatGPT.",
          503:"The ChatGPT connection is unavailable. Reconnect in settings and try again.",
          504:"ChatGPT timed out. Try again or split the task into smaller steps.",
        };
        reject(new Error(errors[code || 0] || "ChatGPT did not return a complete reply. Please retry."));
      }
      pending.current.set(call.id,{finish,search,progress(message,count) {
        lastText = count ? Date.now() : 0;
        lastMessage = message;
        progress(message);
      }});
      signal.addEventListener("abort",cancel,{once:true});
      instance.postMessage({type:"generate",id:call.id,model,payload:call.payload,webSearch:!!search,previousSearch:search});
    });
    signal.throwIfAborted();
    progress("Returning the ChatGPT reply to the agent…");
    const result = await authFetch(backend+"/api/agent/codex-reply",{
      method:"POST",signal:AbortSignal.any([signal,AbortSignal.timeout(12000)]),
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({id:call.id,project_id:project,request_id:requestId,content}),
    });
    if (!result.ok) throw new Error("Could not deliver the ChatGPT response.");
  }

  return {enabled,status,setup,challenge,models,notice,connect,retryLogin,disconnect,respond};
}
