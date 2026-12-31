import {test} from "node:test";
import assert from "node:assert/strict";
import {login} from "../../public/browser-codex/runtime.mjs";

const challenge = {status:"pending",userCode:"fixture",verificationUrl:"https://auth.openai.com/codex/device",retryAfterSeconds:3};
test("one device challenge survives transient errors and honors polling intervals", async()=>{
  const states = [challenge, null, {...challenge,retryAfterSeconds:6}, {status:"authenticated"}];
  const delays=[], paths=[], codes=[];
  await login(async (path, init)=>{
    assert.equal(init.method,"POST");
    paths.push(path);
    const state=states.shift();
    return state ? Response.json(state) : new Response("",{status:502});
  }, data=>codes.push(data), async ms=>delays.push(ms));
  assert.deepEqual(delays,[3000,2000,6000]);
  assert.deepEqual(codes,[{url:challenge.verificationUrl,code:"fixture"}]);
  assert.deepEqual(paths,["/admin/auth/start",...Array(3).fill("/admin/auth/status")]);
});

test("invalid sign-in destinations and expired or rejected logins cannot complete", async()=>{
  for (const [state,error] of [
    [{...challenge,verificationUrl:"https://example.org"},/Invalid device challenge/],
    [{status:"expired"},/Device code expired/],
    [{status:"failed"},/Login failed/],
  ]) {
    await assert.rejects(login(async()=>Response.json(state),()=>assert.fail(),async()=>{}),error);
  }
});

test("device service retries are bounded",async()=>{
  let calls=0;
  await assert.rejects(login(async()=>{calls++;throw new Error("offline")},()=>assert.fail(),async()=>{}),/unavailable/);
  assert.equal(calls,4);
});
