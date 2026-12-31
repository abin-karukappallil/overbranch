import {test} from "node:test";
import assert from "node:assert/strict";
import {readCompletion} from "../../public/browser-codex/completion.mjs";

const delta = text => "data: " + JSON.stringify({choices:[{delta:{content:text}}]}) + "\r\n\r\n";

test("reads split UTF-8 and finishes even when the socket stays open", async () => {
  let cancelled = false;
  const bytes = new TextEncoder().encode(": ping\n\n"+delta("a")+delta("β")+"data: [DONE]\n\n");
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
  const response = Response.json({choices:[{message:{content:"ok"}}]});
  assert.equal(await readCompletion(response,()=>{}),"ok");
});
