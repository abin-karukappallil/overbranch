// Deliver one complete agent tool call. Partial JSON must never be applied as an edit.
export async function readCompletion(response, onProgress) {
  if (response.headers.get("content-type")?.includes("application/json")) {
    const result = await response.json();
    const content = result.choices?.[0]?.message?.content;
    if (!content) throw new Error("Missing completion");
    return content;
  }

  let content = "";
  let buffer = "";
  let finished = false;
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    while (true) {
      const {value, done} = await reader.read();
      buffer += done ? "\n" : value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === "[DONE]") {
          if (!content) throw new Error("Empty completion");
          return content;
        }
        const event = JSON.parse(payload);
        if (event.error) throw new Error("Upstream generation failed");
        const choice = event.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason === "length" || choice.finish_reason === "content_filter")
          throw new Error("Incomplete completion");
        if (choice.delta?.content) content += choice.delta.content;
        if (choice.finish_reason === "stop") finished = true;
        onProgress(content.length);
      }
      if (done) break;
    }
    if (finished && content) return content;
    throw new Error("Interrupted stream");
  } finally {
    void reader.cancel().catch(()=>{});
  }
}
