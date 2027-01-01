import {test} from "node:test";
import assert from "node:assert/strict";
import {modelRequest,requestCompletion,trackSearch} from "../../public/browser-codex/search.mjs";
import {idleWatchdog,readCompletion} from "../../public/browser-codex/completion.mjs";

test("web search is opt-in and does not change the original request",()=>{
  const payload = {instructions:"Edit",input:[{role:"user",content:"Find a paper"}]};
  const defaults = modelRequest("test",payload);
  assert.equal(defaults.tools,undefined);
  assert.equal(defaults.reasoning.effort,"low");
  assert.equal(modelRequest("luna-high",payload).reasoning.effort,"high");
  const enabled = modelRequest("test",payload,undefined,true);
  assert.equal(enabled.reasoning.effort,"low");
  assert.deepEqual(enabled.tools,[{type:"web_search",external_web_access:true,search_context_size:"low"}]);
  assert.equal(enabled.max_tool_calls,1);
  assert.equal(enabled.store,false);
  assert.ok(enabled.instructions.startsWith("Edit"));
  assert.equal(payload.instructions,"Edit");
  assert.equal(payload.tools,undefined);
});

test("streamed citations are collected once, without changing the agent JSON",async()=>{
  let started=0;
  const search=trackSearch(()=>started++);
  const citation={type:"url_citation",title:"Source",url:"https://example.org/paper"};
  const events=[
    {type:"response.web_search_call.searching"},
    {type:"response.output_text.annotation.added",annotation:citation},
    {type:"response.output_text.delta",delta:'{"done":true}'},
    {type:"response.completed",response:{status:"completed",output:[
      {type:"web_search_call"},
      {type:"message",content:[{type:"output_text",annotations:[
        citation,{...citation,url:"javascript:alert(1)"},{...citation,url:"https://user@host.com/"}
      ]}]},
    ]}},
  ];
  const stream=events.map(event=>"data: "+JSON.stringify(event)+"\n\n").join("");
  assert.equal(await readCompletion(new Response(stream),()=>{},search.observe),'{"done":true}');
  assert.equal(started,1);
  assert.deepEqual(search.result(),{searched:true,sources:[{title:citation.title,url:citation.url}]});
});

test("an ordinary response does not imply that a search occurred",async()=>{
  const search=trackSearch(()=>assert.fail());
  await readCompletion(Response.json({status:"completed",output_text:"ok"}),()=>{},search.observe);
  assert.deepEqual(search.result(),{searched:false,sources:[]});
});

test("slow search stays alive across SSE keepalives and reports completion",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const controller = new AbortController();
  const idle = idleWatchdog(controller);
  const stages = [];
  const search = trackSearch(stage=>stages.push(stage));
  let stream;
  const response = new Response(new ReadableStream({start(c){stream=c;}}));
  const reply = readCompletion(response,()=>{},search.observe,idle.reset);
  async function send(line) {
    stream.enqueue(new TextEncoder().encode(line+"\n\n"));
    await new Promise(resolve=>setImmediate(resolve));
  }
  await send('data: {"type":"response.web_search_call.searching"}');
  t.mock.timers.tick(120_000);
  await send(': keepalive');
  t.mock.timers.tick(120_000);
  assert.equal(controller.signal.aborted,false);
  await send('data: {"type":"response.web_search_call.completed"}');
  await send('data: {"type":"response.completed","response":{"output_text":"done"}}');
  assert.equal(await reply,"done");
  assert.deepEqual(stages,["searching","searched"]);
  idle.stop();
  t.mock.timers.tick(200_000);
  assert.equal(controller.signal.aborted,false);
});

test("silent connections are aborted after three minutes",t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  const controller = new AbortController();
  const idle = idleWatchdog(controller);
  t.mock.timers.tick(180_000);
  assert.equal(controller.signal.reason.name,"TimeoutError");
  idle.stop();
});

test("a multi-step edit reuses research only within the current prompt",()=>{
  const payload = {input:[{role:"user",content:"Create a presentation"}]};
  const previous = {searched:true,sources:[{url:"https://example.org/",title:"Example"}]};
  const steps = [undefined,previous,previous,previous].map(prior=>modelRequest("test",payload,prior,true));
  assert.equal(steps.filter(body=>body.tools).length,1);
  assert.match(steps[1].input.at(-1).content,/https:\/\/example.org/);
  assert.equal(payload.input.length,1);
  assert.ok(modelRequest("test",payload,{searched:false,sources:[]},true).tools);
});

test("an endpoint rejecting optional fields still gets automatic search",async()=>{
  const calls = [];
  const data = {model:"test",payload:{input:[]},webSearch:true};
  const request = async (_,init)=>{
    calls.push(JSON.parse(init.body));
    return new Response(null,{status:calls.length===1?400:200});
  };
  assert.equal((await requestCompletion(request,data,new AbortController().signal)).status,200);
  assert.equal(calls.length,2);
  assert.equal(calls[0].max_tool_calls,1);
  assert.equal(calls[1].max_tool_calls,undefined);
  assert.deepEqual(calls[1].tools,[{type:"web_search",external_web_access:true}]);
  await requestCompletion(request,data,new AbortController().signal);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].tools,calls[1].tools);
});

test("web search off omits the tool on every step and buffered retry",async()=>{
  const data = {model:"test",payload:{input:[],instructions:"Edit"},webSearch:false};
  const bodies=[];
  const request=async(_,init)=>{
    bodies.push(JSON.parse(init.body));
    return new Response(null,{status:200});
  };
  for (const stream of [true,false]) {
    await requestCompletion(request,data,new AbortController().signal,stream);
    data.previousSearch={searched:true,sources:[{url:"https://example.org/old"}]};
  }
  assert.deepEqual(bodies.map(body=>body.stream),[true,false]);
  for (const body of bodies) {
    assert.equal(body.tools,undefined);
    assert.equal(body.max_tool_calls,undefined);
    assert.deepEqual(body.input,[]);
    assert.match(body.instructions,/Web search is disabled/);
  }
});

test("the outgoing request honors effort on streaming and buffered attempts",async()=>{
  for (const effort of ["low","medium","high","xhigh"]) {
    for (const stream of [true,false]) {
      const request=async(_,init)=>{
        assert.equal(JSON.parse(init.body).reasoning.effort,effort);
        return new Response();
      };
      await requestCompletion(request,{model:"luna-"+effort,payload:{input:[]}},new AbortController().signal,stream);
    }
  }
});

test("editor functions survive optional research and subsequent turns",()=>{
  const tool = {type:"function",name:"replace_text"};
  const payload = {instructions:"Edit",input:[],tools:[tool],tool_choice:"required"};
  for (const body of [modelRequest("test",payload),modelRequest("test",payload,null,true),
      modelRequest("test",payload,{searched:true,sources:[]},true)]) {
    assert.ok(body.tools.includes(tool));
    assert.equal(body.tool_choice,"required");
  }
});
