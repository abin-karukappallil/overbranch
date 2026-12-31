// Per-account keys never leave IndexedDB or the dedicated worker.
async function transaction(user, action) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("ob-codex", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("accounts");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("accounts", "readwrite");
      const req = action(tx.objectStore("accounts"), user);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

// Probe only for key presence. Session contents stay in the worker.
export const hasSession = user => transaction(user, (store, id) => store.count(id)).then(count => count > 0);
export const forget = user => transaction(user, (store, id) => store.delete(id));
export async function restore(user, vm, models = []) {
  const saved = await transaction(user, (store, id) => store.get(id));
  if (!saved) return false;
  const bytes = await crypto.subtle.decrypt({name:"AES-GCM", iv:saved.iv}, saved.key, saved.value);
  const result = await vm.exec("sh", ["-ec",
    "umask 077; mkdir -p /root/.config/codex-oauth-proxy; cat > /root/.config/codex-oauth-proxy/auth.json"
  ], {input:new Uint8Array(bytes)});
  if (result.exitCode) throw new Error("Restore failed");
  if (Array.isArray(saved.models)) models.push(...saved.models);
  return true;
}

export async function save(user, vm, models = []) {
  const result = await vm.exec("cat", ["/root/.config/codex-oauth-proxy/auth.json"], {encoding:"buffer"});
  if (result.exitCode || !result.stdout.length) throw new Error("No session");
  const key = await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const value = await crypto.subtle.encrypt({name:"AES-GCM",iv}, key, result.stdout);
  await transaction(user, (store,id) => store.put({key,iv,value,models},id));
}
