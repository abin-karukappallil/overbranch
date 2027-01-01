// Only a terminal Responses event can release a tool call to the agent.
function completedText(response, deltas = "", finished = []) {
  if (!response || response.error || (response.status && response.status !== "completed"))
    throw new Error("Incomplete response");
  const calls = response.output?.filter(item => item.type === "function_call") || [];
  if (calls.length || finished.length) {
    const tool_calls = (calls.length ? calls : finished).map(item => {
      if (!item.name || (item.status && item.status !== "completed"))
        throw new Error("Incomplete function call");
      const args = JSON.parse(item.arguments);
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new Error("Invalid function arguments");
      return {name:item.name, arguments:args};
    });
    return JSON.stringify({tool_calls});
  }
  const text = response.output_text || response.output
    ?.filter(item => item.type === "message")
    .flatMap(item => item.content)
    .filter(part => part.type === "output_text")
    .map(part => part.text).join("") || deltas;
  if (!text?.trim()) throw new Error("Missing completion");
  return text;
}

// Count transport activity (including SSE comments) separately from generated text.
export function idleWatchdog(controller) {
  let timer;
  function reset() {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException("Idle stream", "TimeoutError")), 180_000);
  }
  reset();
  return {reset, stop: () => clearTimeout(timer)};
}

export async function readCompletion(response, onProgress, observe = () => {}, activity = () => {}, signal) {
  signal?.throwIfAborted();
  if (response.headers.get("content-type")?.includes("application/json")) {
    const result = await response.json();
    observe({type:"response.completed",response:result});
    return completedText(result);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const finished = [];
  let buffer = "";
  let content = "";
  let argumentLength = 0;
  // vm.fetch can leave a pending body read after headers have arrived.
  // Cancel the reader directly on Stop or a transport timeout.
  let stalled = false, deadline;
  const cancel = () => { void reader.cancel().catch(()=>{}); };
  signal?.addEventListener("abort", cancel, {once:true});
  function watchProgress() {
    clearTimeout(deadline);
    deadline = setTimeout(() => {
      stalled = true;
      cancel();
    }, 45_000);
  }
  try {
    while (true) {
      const {value, done} = await reader.read();
      signal?.throwIfAborted();
      if (stalled) throw new DOMException("Reply stopped growing", "TimeoutError");
      if (value) activity();
      // Split only the incoming chunk. Large terminal events span many reads.
      const lines = (done ? "\n" : value).split("\n");
      lines[0] = buffer + lines[0];
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") throw new Error("Missing response.completed");
        const event = JSON.parse(payload);
        observe(event);
        if (["response.failed","response.incomplete","error"].includes(event.type) || event.error)
          throw new Error("Incomplete generation");
        if (event.type === "response.completed" ||
            (event.type === "response.done" && event.response?.status === "completed"))
          return completedText(event.response, content, finished);
        if (event.type === "response.output_item.done" && event.item?.type === "function_call")
          finished.push(event.item);
        if (event.type === "response.function_call_arguments.delta" && event.delta) {
          watchProgress();
          onProgress(content.length + (argumentLength += event.delta.length));
        }
        // Some models send a preamble before switching to research or
        // reasoning. Those phases have their own progress, not text deltas.
        if (content && (event.type === "response.web_search_call.searching" ||
            (event.type === "response.output_item.added" && ["web_search_call","reasoning"].includes(event.item?.type)))) {
          clearTimeout(deadline);
        } else if (content && (event.type === "response.output_item.done" ||
                   event.type === "response.web_search_call.completed" || event.type === "response.output_text.done")) {
          watchProgress();
        }
        if (event.type === "response.output_text.delta" && typeof event.delta === "string" && event.delta) {
          content += event.delta;
          watchProgress();
          onProgress(content.length);
        }
      }
      if (done) throw new Error("Interrupted stream");
    }
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    cancel();
  }
}
