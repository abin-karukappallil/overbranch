"use client";

import {useEffect, useRef, useState} from "react";
import {toast} from "sonner";
import {authFetch} from "@/lib/api-client";
import {forget} from "../../public/browser-codex/vault.mjs";

type Status = "offline" | "starting" | "verify" | "ready" | "failed";
type Challenge = {code:string; url:string};
type Reply = {id:string; messages:unknown[]};

export function useBrowserCodex(user:string | undefined, backend:string, select:(model:string)=>void) {
  const [enabled,setEnabled] = useState(false);
  const [status,setStatus] = useState<Status>("offline");
  const [challenge,setChallenge] = useState<Challenge>();
  const [models,setModels] = useState<string[]>([]);
  const [notice,setNotice] = useState("");
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<string,{
    finish:(response?:string,status?:number)=>void;
    progress:(message:string)=>void;
  }>());
  const marker = "ob-codex-connected:" + user;

  function stop() {
    worker.current?.terminate();
    worker.current = null;
    pending.current.forEach(call=>call.finish(undefined,503));
    pending.current.clear();
  }

  function connect(resume = false) {
    if (!user) return;
    stop();
    setChallenge(undefined);
    setNotice("");
    setStatus("starting");
    let timeout:ReturnType<typeof setTimeout>;
    function fail(message:string) {
      clearTimeout(timeout);
      stop();
      setStatus("failed");
      setNotice(message);
      setChallenge(undefined);
      toast.error(message);
    }
    if (!window.isSecureContext || !navigator.locks) {
      fail("ChatGPT needs HTTPS or localhost and a browser with Web Locks.");
      return;
    }
    const instance = new Worker("/browser-codex/worker.mjs",{type:"module"});
    worker.current = instance;
    const expired = () => {
      if (instance === worker.current) fail("ChatGPT connection timed out. Reconnect to try again.");
    };
    timeout = setTimeout(expired,180000);
    instance.onerror = () => fail("Unable to start the browser runtime.");
    instance.onmessage = async ({data})=>{
      if (instance !== worker.current) return;
      if (data.type === "ticket") {
        try {
          const response = await authFetch(backend+"/api/codex/ticket",{method:"POST"});
          if (!response.ok) throw new Error();
          const {ticket} = await response.json();
          instance.postMessage({type:"ticket",id:data.id,ticket});
        } catch {
          if (worker.current === instance) fail("Relay authorization failed. Check your Overbranch session.");
        }
      } else if (data.type === "verify") {
        clearTimeout(timeout);
        timeout = setTimeout(expired,900000);
        setChallenge({code:data.code,url:data.url});
        setStatus("verify");
      } else if (data.type === "ready") {
        clearTimeout(timeout);
        setChallenge(undefined);
        setModels(data.models);
        setStatus("ready");
        select("chatgpt:"+data.models[0]);
        if (data.remembered) localStorage.setItem(marker,"1");
        else setNotice("Connected for this tab only.");
        toast.success("ChatGPT connected");
      } else if (data.type === "progress") {
        const message = data.stage === "sending" ? "Waiting for ChatGPT…" :
          data.count ? `Receiving ChatGPT reply · ${data.count.toLocaleString()} characters` :
          "ChatGPT is processing the request…";
        pending.current.get(data.id)?.progress(message);
      } else if (data.type === "result") {
        pending.current.get(data.id)?.finish(data.content,data.status);
      } else if (data.type === "failed") {
        fail(data.busy ? "ChatGPT is active in another tab. Close it and reconnect." :
          "Could not connect to ChatGPT. Check device login and relay availability.");
      }
    };
    instance.postMessage({type:"connect",user,backend,resume});
  }

  useEffect(()=>{
    let active=true;
    setModels([]);
    setEnabled(false);
    setStatus("offline");
    setChallenge(undefined);
    if (user) fetch(backend+"/api/codex/config").then(r=>r.json()).then(config=>{
      if (!active || !config.enabled) return;
      setEnabled(true);
      if (localStorage.getItem(marker)) {
        select("chatgpt:pending");
        connect(true);
      }
    }).catch(()=>{});
    return ()=>{active=false; stop();};
    // The connection lives for the current account and backend.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[user,backend]);

  async function disconnect() {
    stop();
    setStatus("offline");
    setChallenge(undefined);
    setModels([]);
    setNotice("");
    localStorage.removeItem(marker);
    if (user) await forget(user).catch(()=>toast.error("Could not clear local credentials."));
  }

  async function respond(call:Reply, model:string, project:string, requestId:string,
    signal:AbortSignal, progress:(message:string)=>void) {
    const instance = worker.current;
    if (!instance || !models.includes(model)) throw new Error("Reconnect ChatGPT and select a model.");
    signal.throwIfAborted();
    progress("Sending the request to the browser worker…");
    const content = await new Promise<string>((resolve,reject)=>{
      const cancel = () => {
        instance.postMessage({type:"cancel",id:call.id});
        finish(undefined,504);
      };
      const timer = setTimeout(cancel,135000);
      function finish(text?:string,code?:number) {
        clearTimeout(timer);
        signal.removeEventListener("abort",cancel);
        pending.current.delete(call.id);
        if (text) return resolve(text);
        const errors:Record<number,string> = {
          401:"ChatGPT sign-in expired. Reconnect in settings.",
          403:"ChatGPT denied this request. Check your account and model access.",
          409:"The ChatGPT worker is busy. Try again in a moment.",
          429:"Codex usage limit reached. Try again later.",
          504:"ChatGPT timed out. Retry or reconnect in settings.",
        };
        reject(new Error(errors[code || 0] || "ChatGPT did not return a complete reply. Please retry."));
      }
      pending.current.set(call.id,{finish,progress});
      signal.addEventListener("abort",cancel,{once:true});
      instance.postMessage({type:"generate",id:call.id,model,messages:call.messages});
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

  return {enabled,status,challenge,models,notice,connect,disconnect,respond};
}
