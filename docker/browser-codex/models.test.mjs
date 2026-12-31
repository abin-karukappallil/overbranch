import {test} from "node:test";
import assert from "node:assert/strict";
import {defaultChatGPTModel,loadModels} from "../../public/browser-codex/models.mjs";

const upstream = status => new Response("Failed to list models: failed to list models: upstream returned "+status+": private detail",{status:502});
const noop = async()=>{};

test("temporary model errors retry and persist the post-refresh session",async()=>{
  let token = "old";
  const saved=[], steps=[];
  const result = await loadModels(async()=>{
    if (token === "old") {
      token="rotated";
      return upstream(503);
    }
    return Response.json({data:[{id:"a"},{id:"a"},{id:"b"}]});
  },[],async ids=>saved.push({ids,token}),n=>steps.push(n),noop);
  assert.deepEqual(result,{models:["a","b"],cached:false,remembered:true});
  assert.deepEqual(saved,[{ids:[],token:"rotated"},{ids:["a","b"],token:"rotated"}]);
  assert.deepEqual(steps,[0,1]);
});

test("only transient failures can reuse models belonging to a restored session",async()=>{
  let calls=0;
  const result=await loadModels(async()=>{calls++;return upstream(503)},["a"],noop,noop,noop);
  assert.equal(calls,3);
  assert.equal(result.cached,true);
  assert.deepEqual(result.models,["a"]);
  await assert.rejects(loadModels(async()=>upstream(503),[],noop,noop,noop),{modelStatus:503});
});

test("auth, permission, empty list and quota errors cannot claim cached access",async()=>{
  for (const status of [401,403,429,204]) {
    let saved;
    await assert.rejects(loadModels(async()=>status===401 ? new Response("",{status}) :
      status===204 ? Response.json({data:[]}) : upstream(status),["old"],async ids=>{saved=ids},
      noop,()=>assert.fail()),{modelStatus:status,message:"Model list failed"});
    assert.deepEqual(saved,[]);
  }
});

test("prefer Luna High after sign-in and only select available models",()=>{
  const other = "gpt-6-luna-medium";
  assert.equal(defaultChatGPTModel([other,"gpt-6-luna","gpt-6-luna-high"]),"gpt-6-luna-high");
  assert.equal(defaultChatGPTModel([other,"luna-high"]),"luna-high");
  assert.equal(defaultChatGPTModel([other,"gpt-6-luna"]),"gpt-6-luna");
  assert.equal(defaultChatGPTModel([other]),other);
});
