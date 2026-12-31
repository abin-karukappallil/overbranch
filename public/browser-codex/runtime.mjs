const hashes = {
  proxy: "770bedd8e075d8b48ed7b46294a4075108bd925ac704aa60e0d91260d1d096cd",
  codex: "d18547f82cd1c96d6610efd397cf313a64da3803bc2ee037fe20002ff65d624e",
};

export async function install(vm, asset, withCli = true) {
  for (const name of ["roots.pem", "proxy", "codex"]) {
    if (!withCli && name === "codex") continue;
    const input = await asset(name);
    if (hashes[name]) {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", input));
      if (Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== hashes[name])
        throw new Error("Invalid " + name + " binary");
    }
    const result = await vm.exec("sh", ["-ec", 'cat > "/tmp/$1"; chmod 700 "/tmp/$1"', "sh", name], {input});
    if (result.exitCode !== 0) throw new Error("Failed to install " + name);
  }
}

export const env = {SSL_CERT_FILE: "/tmp/roots.pem", CODEX_HOME: "/root/.codex"};
export async function startProxy(vm) {
  const key = crypto.randomUUID();
  const proc = await vm.spawn("/tmp/proxy", [], {pty:false, env:{...env, ADMIN_API_KEY:key}});
  for (const stream of [proc.stdout, proc.stderr]) {
    stream.pipeTo(new WritableStream({write() {}})).catch(() => {});
  }
  const request = (path, init = {}) => vm.fetch("http://localhost:9879" + path, {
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

export async function login(vm, verify) {
  await vm.exec("mkdir", ["-p", env.CODEX_HOME]);
  const proc = await vm.spawn("/tmp/codex", ["app-server"], {pty:false, env});
  proc.stderr.pipeTo(new WritableStream({write(){}})).catch(()=>{});
  const writer = proc.stdin.getWriter();
  const send = message => writer.write(new TextEncoder().encode(JSON.stringify(message)+"\n"));
  await send({id:1,method:"initialize",params:{clientInfo:{name:"overbranch",version:"0.1.0"}}});
  let pending = "";
  let loginId;
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const {id,method,params,result,error} = JSON.parse(line);
      if (error) throw new Error("Codex RPC failed at step " + id + " (" + error.code + ")");
      if (id === 1) {
        await send({method:"initialized",params:{}});
        await send({id:2,method:"account/login/start",params:{type:"chatgptDeviceCode"}});
      } else if (id === 2) {
        const url = new URL(result.verificationUrl);
        if (url.origin !== "https://auth.openai.com" || !result.userCode || !result.loginId)
          throw new Error("Invalid device challenge");
        loginId = result.loginId;
        verify({code:result.userCode,url:url.href});
      } else if (method === "account/login/completed" && loginId && params.loginId === loginId) {
        await writer.close();
        if (!params.success) throw new Error("Login failed");
        return;
      }
    }
  }
  throw new Error("Login process ended before approval");
}
