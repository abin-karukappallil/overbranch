import assert from "node:assert/strict";
import test from "node:test";
import { BrowserTexWorker } from "../../lib/browser-tex/client.ts";

async function start(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let worker;
  globalThis.window = { location: { href: "http://localhost/" } };
  globalThis.Worker = class {
    constructor() { worker = this; }
    postMessage({ id, kind }) {
      this.id = id;
      if (kind === "catalog") this.reply({ value: [] });
      if (kind === "cancel") this.cancelled = true;
    }
    reply(data) { this.onmessage({ data: { id: this.id, ...data } }); }
    terminate() { this.terminated = true; }
  };
  t.after(() => { delete globalThis.window; delete globalThis.Worker; });
  const client = new BrowserTexWorker();
  const controller = new AbortController();
  await client.images(controller.signal);
  const result = client.compile({}, controller.signal, () => {});
  await Promise.resolve();
  return { worker, result, controller, tick: ms => t.mock.timers.tick(ms) };
}

test("active passes can cross five minutes and finish without losing the worker", async t => {
  const { worker, result, tick } = await start(t);
  for (let page = 1; page <= 42; page++) {
    tick(10000);
    worker.reply({ progress: "TeX › [" + page });
  }
  worker.reply({ value: { buildId: 1 } });
  assert.equal((await result).buildId, 1);
  tick(3600000);
  assert(!worker.terminated);
});

test("silence is measured from the last worker output", async t => {
  const { worker, result, tick } = await start(t);
  tick(290000);
  worker.reply({ progress: "TeX › [38" });
  tick(299999);
  assert(!worker.terminated);
  tick(1);
  await assert.rejects(result, /without compiler output/);
  assert(worker.terminated);
});

test("continued output cannot bypass the overall limit", async t => {
  const { worker, result, tick } = await start(t);
  for (let i = 0; i < 14; i++) {
    tick(240000);
    worker.reply({ progress: "TeX › more output" });
  }
  tick(240000);
  await assert.rejects(result, /1-hour limit/);
});

test("cancelling a long build still stops an unresponsive worker", async t => {
  const { worker, result, controller, tick } = await start(t);
  controller.abort();
  assert(worker.cancelled);
  tick(3000);
  await assert.rejects(result, { name: "AbortError" });
});
