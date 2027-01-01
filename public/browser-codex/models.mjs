export function defaultChatGPTModel(ids) {
  return ids.find(id => id === "gpt-6-luna")
    ?? ids.find(id => id === "gpt-6-luna-high")
    ?? ids.find(id => /(^|-)luna-high$/i.test(id))
    ?? ids.find(id => /(^|-)luna$/i.test(id))
    ?? ids[0];
}

// The guest wraps upstream failures in HTTP 502. Only extract the status,
// never forward the upstream body (which may contain account details).
async function list(request) {
  const response = await request("/v1/models", {signal:AbortSignal.timeout(35000)});
  if (!response.ok) {
    let status = response.status;
    if (status === 502) {
      const text = await response.text();
      const match = /^Failed to list models: failed to list models: upstream returned (\d{3}):/.exec(text);
      if (match) status = Number(match[1]);
      else if (text.startsWith("Failed to list models: failed to get credentials:")) status = 401;
    } else {
      void response.body?.cancel().catch(()=>{});
    }
    return {status};
  }
  const {data} = await response.json();
  if (!Array.isArray(data)) return {status:502};
  const ids = [...new Set(data.map(m=>m?.id).filter(id=>typeof id === "string" && id.trim()))];
  return ids.length ? {ids} : {status:204};
}

export async function loadModels(request, cached, persist, progress, wait = ms=>new Promise(r=>setTimeout(r,ms))) {
  for (let attempt=0; ; attempt++) {
    progress(attempt);
    const {ids,status} = await list(request).catch(()=>({status:502}));
    // Listing models may rotate credentials, including on a failed retry.
    // Persist the latest guest file before reporting readiness or failure.
    const temporary = status >= 500 || status === 408;
    const models = ids || (temporary ? cached : []);
    const remembered = await persist(models).then(()=>true,()=>false);
    if (ids) return {models,remembered,cached:false};
    if (!temporary || attempt === 2) {
      if (models.length) return {models,remembered,cached:true};
      throw Object.assign(new Error("Model list failed"), {modelStatus:status});
    }
    await wait(1000 * (attempt+1));
  }
}
