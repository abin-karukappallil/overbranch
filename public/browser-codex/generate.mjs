import {idleWatchdog, readCompletion} from "./completion.mjs";
import {requestCompletion, trackSearch} from "./search.mjs";

// Retry only a lost stream. The agent receives a single terminal response
// for the original call ID, so no editor tool is replayed.
export async function generate(request, data, signal, progress) {
  const started = performance.now();
  for (const stream of [true,false]) {
    if (signal.aborted) return {status:499};
    const canRetry = () => stream && !signal.aborted && performance.now()-started < 480_000;
    const attempt = new AbortController();
    const combined = AbortSignal.any([signal,attempt.signal]);
    const idle = idleWatchdog(attempt);
    let received = false;
    try {
      progress(stream ? "sending" : "retrying");
      const response = await requestCompletion(request,data,combined,stream);
      if (!response.ok) {
        void response.body?.cancel().catch(()=>{});
        if (canRetry() && [502,503,504].includes(response.status)) continue;
        return {status:response.status};
      }
      idle.reset();
      if (stream) progress("connected");
      let nextUpdate = 0;
      const search = trackSearch(stage=>progress(stage));
      function observe(event) {
        search.observe(event);
        if (event.type === "response.output_item.added" && event.item?.type === "reasoning")
          progress("reasoning");
        if (event.type === "response.output_text.done") progress("finalizing");
      }
      const content = await readCompletion(response, count=>{
        received = true;
        if (performance.now() >= nextUpdate) {
          progress("receiving",count);
          nextUpdate = performance.now()+500;
        }
      },observe,idle.reset,combined);
      combined.throwIfAborted();
      return {content,search:search.result()};
    } catch (error) {
      if (signal.aborted) return {status:499};
      const timeout = attempt.signal.aborted || error.name === "TimeoutError";
      const interrupted = timeout || error.message === "Interrupted stream" ||
        error.message === "Missing response.completed" || error.name === "TypeError" ||
        error.name === "SyntaxError" || error.message === "Missing completion";
      // Keep both attempts within the editor's original ten-minute budget.
      if (canRetry() && interrupted) continue;
      return {status:timeout ? (stream && !received ? 408 : 524) : 502};
    } finally {
      idle.stop();
      attempt.abort();
    }
  }
}
