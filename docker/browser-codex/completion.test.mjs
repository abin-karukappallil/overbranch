import {test} from "node:test";
import assert from "node:assert/strict";
import {readCompletion} from "../../public/browser-codex/completion.mjs";

const delta = text => "data: " + JSON.stringify({type:"response.output_text.delta",delta:text}) + "\r\n\r\n";

test("reads split UTF-8 and finishes even when the socket stays open", async () => {
  let cancelled = false;
  const bytes = new TextEncoder().encode(": ping\n\n"+delta("a")+delta("β")+'data: {"type":"response.completed","response":{"status":"completed"}}\n\n');
  const response = new Response(new ReadableStream({
    start(c) { for (const byte of bytes) c.enqueue(Uint8Array.of(byte)); },
    cancel() { cancelled = true; },
  }));
  const counts = [];
  assert.equal(await readCompletion(response,n=>counts.push(n)), "aβ");
  assert.deepEqual(counts,[1,2]);
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(cancelled);
});

test("does not apply interrupted, empty or failed tool replies",async()=>{
  for (const data of [delta("partial"),"data: [DONE]\n",delta("partial")+'data: {"error":{}}\n']) {
    await assert.rejects(readCompletion(new Response(data),()=>{}));
  }
});

test("accepts a complete JSON response",async()=>{
  const response = Response.json({status:"completed",output:[{type:"message",content:[{type:"output_text",text:"ok"}]}]});
  assert.equal(await readCompletion(response,()=>{}),"ok");
});

test("ignores reasoning and uses terminal output when no text delta was sent", async () => {
  const events = [
    {type:"response.reasoning_summary_text.delta",delta:"ignore"},
    {type:"response.completed",response:{status:"completed",output:[
      {type:"reasoning",summary:[]},
      {type:"message",content:[{type:"output_text",text:"final"}]},
    ]}},
  ];
  const stream = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
  assert.equal(await readCompletion(new Response(stream),()=>{}), "final");
});

test("rejects a partial tool call on a terminal failure",async()=>{
  for (const type of ["response.failed","response.incomplete"]) {
    const stream = delta("partial") + "data: " + JSON.stringify({type}) + "\n\n";
    await assert.rejects(readCompletion(new Response(stream),()=>{}));
  }
});

function liveReply() {
  let stream, cancelled = false;
  const response = new Response(new ReadableStream({
    start(c) { stream = c; },
    cancel() { cancelled = true; },
  }));
  return {
    response, cancelled:()=>cancelled,
    async send(data) {
      stream.enqueue(new TextEncoder().encode(data));
      await new Promise(resolve=>setImmediate(resolve));
    },
  };
}

test("13,452 characters followed by keepalives cannot hang or release a partial edit",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const stream = liveReply();
  const counts = [];
  const reply = readCompletion(stream.response,count=>counts.push(count));
  await stream.send(delta("a".repeat(13452)));
  t.mock.timers.tick(30000);
  await stream.send(': ping\n\n'+delta("")+'data: {"type":"response.in_progress"}\n\n');
  t.mock.timers.tick(15000);
  await assert.rejects(reply,{name:"TimeoutError"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(counts,[13452]);
  assert.ok(stream.cancelled());
});

test("new text extends the deadline and a completed reply supersedes partial deltas",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const stream = liveReply();
  const reply = readCompletion(stream.response,()=>{});
  await stream.send(delta("a"));
  t.mock.timers.tick(30000);
  await stream.send(delta("b"));
  t.mock.timers.tick(30000);
  await stream.send('data: {"type":"response.completed","response":{"status":"completed","output_text":"abc"}}\n\n');
  assert.equal(await reply,"abc");
});

test("Stop interrupts a pending read even if the underlying fetch ignores abort",async()=>{
  const stream = liveReply();
  const controller = new AbortController();
  const reply = readCompletion(stream.response,()=>{},undefined,undefined,controller.signal);
  await stream.send(delta("partial"));
  controller.abort();
  await assert.rejects(reply,{name:"AbortError"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(stream.cancelled());
});

import {generate} from "../../public/browser-codex/generate.mjs";

const call = {model:"test",payload:{input:[],instructions:"Edit"}};
test("a stalled stream retries once buffered and sends only the replacement",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const stream = liveReply();
  const calls = [], stages = [];
  const request = async (_,init)=>{
    const {stream:streaming,store}=JSON.parse(init.body);
    assert.equal(store,false);
    calls.push(streaming);
    return streaming ? stream.response : Response.json({status:"completed",output_text:'{"done":true}'});
  };
  const reply = generate(request,call,new AbortController().signal,stage=>stages.push(stage));
  await stream.send(delta("incomplete"));
  t.mock.timers.tick(44999);
  assert.deepEqual(calls,[true]);
  t.mock.timers.tick(1);
  assert.equal((await reply).content,'{"done":true}');
  assert.deepEqual(calls,[true,false]);
  assert.ok(stages.includes("retrying"));
});

test("search after a text preamble can exceed the text deadline",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const stream=liveReply();
  let calls=0;
  const result=generate(async()=>{calls++;return stream.response},call,new AbortController().signal,()=>{});
  await stream.send(delta("Checking sources"));
  await stream.send('data: {"type":"response.web_search_call.searching"}\n\n');
  t.mock.timers.tick(130000);
  await stream.send('data: {"type":"response.completed","response":{"status":"completed","output_text":"done"}}\n\n');
  assert.equal((await result).content,"done");
  assert.equal(calls,1);
});

test("Stop and explicit failure never trigger a second generation",async()=>{
  for (const stop of [true,false]) {
    const controller=new AbortController();
    const stream=liveReply();
    let calls=0;
    const result=generate(async()=>{calls++;return stream.response},call,controller.signal,()=>{});
    await stream.send(delta("partial"));
    if (stop) controller.abort();
    else await stream.send('data: {"type":"response.failed"}\n\n');
    assert.equal((await result).status,stop?499:502);
    assert.equal(calls,1);
  }
});

test("recovers once from early disconnects, truncated events and gateway errors",async()=>{
  for (const first of [new Response(""),new Response('data: {"type":'),new Response(null,{status:502}),
    new Response(delta("partial")+'data: {"type":')]) {
    const calls=[];
    const result=await generate(async(_,init)=>{
      calls.push(JSON.parse(init.body).stream);
      return calls.length===1 ? first : Response.json({status:"completed",output_text:"replacement"});
    },call,new AbortController().signal,()=>{});
    assert.deepEqual(calls,[true,false]);
    assert.equal(result.content,"replacement");
  }
});

test("repeated disconnects stop after one retry without releasing partial text",async()=>{
  let calls=0;
  const result=await generate(async()=>{calls++;return new Response(delta("partial"));},
    call,new AbortController().signal,()=>{});
  assert.equal(calls,2);
  assert.deepEqual(result,{status:502});
});

test("completed editor calls take precedence over commentary and run once", async () => {
  const args = {old_str:"",new_str:"\\documentclass{beamer}\n\\title{Cyber Threats}"};
  const item = {type:"function_call",name:"replace_text",arguments:JSON.stringify(args)};
  const stream = delta("Creating slides") + [
    {type:"response.output_item.done",item},
    {type:"response.completed",response:{output:[item]}},
  ].map(event => "data: "+JSON.stringify(event)+"\n\n").join("");
  assert.deepEqual(JSON.parse(await readCompletion(new Response(stream),()=>{})),
    {tool_calls:[{name:"replace_text",arguments:args}]});
  await assert.rejects(readCompletion(Response.json({output:[{...item,arguments:"{"}]}),()=>{}));
});
