export const proxyHash = "c817f5f7bb8ad661057d7cba797a31b1b088bc53cf8ff609cd3542c39a9739c8";

export async function install(vm, asset) {
  for (const name of ["roots.pem","proxy"]) {
    const input = await asset(name);
    if (name === "proxy") {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
      if (Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== proxyHash)
        throw new Error("Invalid proxy binary");
    }
    const result = await vm.exec("sh", ["-ec", 'cat > "/tmp/$1"; chmod 700 "/tmp/$1"', "sh", name], {input});
    if (result.exitCode !== 0) throw new Error("Failed to install " + name);
  }
}

export const env = {SSL_CERT_FILE: "/tmp/roots.pem"};
export async function startProxy(vm) {
  const key = crypto.randomUUID();
  const proc = await vm.spawn("/tmp/proxy", [], {pty:false, env:{...env, ADMIN_API_KEY:key}});
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.pipeTo(new WritableStream({write() {}})).catch(() => {});
  }
  const request = (path, init = {}) => vm.fetch("http://127.0.0.1:9879" + path, {
    ...init, headers: {Authorization: "Bearer " + key, "Content-Type":"application/json"},
  });
  for (let i = 0; i < 60; i++) {
    const health = await request("/health").catch(() => null);
    if (health?.ok) {
      await health.text();
      return request;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("Proxy did not start");
}

// The guest owns the pending device session and token exchange. Only the
// challenge and status cross the loopback boundary. Respect server polling.
export async function login(request, verify, wait = ms => new Promise(resolve => setTimeout(resolve,ms))) {
  let path = "/admin/auth/start";
  let failures = 0;
  for (;;) {
    const response = await request(path, {method:"POST",body:"{}"}).catch(()=>null);
    if (!response?.ok) {
      await response?.body?.cancel().catch(()=>{});
      if ((!response || response.status >= 500) && ++failures <= 3) {
        await wait(2000 * failures);
        continue;
      }
      throw new Error("Device service unavailable");
    }
    failures = 0;
    const state = await response.json();
    if (state.status === "authenticated") return;
    if (state.status === "expired") throw new Error("Device code expired");
    if (state.status !== "pending") throw new Error("Login failed");
    if (path === "/admin/auth/start") {
      if (state.verificationUrl !== "https://auth.openai.com/codex/device" || !state.userCode)
        throw new Error("Invalid device challenge");
      verify({code:state.userCode,url:state.verificationUrl});
      path = "/admin/auth/status";
    }
    await wait(Math.max(1,Number(state.retryAfterSeconds) || 5)*1000);
  }
}
