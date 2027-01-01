# Browser Codex (experimental)

Run `bash docker/browser-codex/build.sh` from the repository root with Node 22+,
Go (toolchain 1.25.7), GNU tar, curl and sha256sum. Set `ENABLE_CHATGPT_CONNECT=true`
in the backend environment and start one backend worker. Docker Compose passes
the same flag to the image build. Rebuild after changing the flag. The generated
runtime is ignored by Git. No Linux installation is required on client devices.

Use HTTPS or localhost. In a signed-in editor, choose **Connect ChatGPT** from
the model selector or open **ChatGPT and API settings**. First setup loads
roughly 23 MB and allocates a 512 MiB guest. The local ARM64 build of
codex-oauth-proxy uses its device authorization handlers with a guest-local
store. No CLI download or Cloudflare KV is needed. The build pins the source
archive and Go toolchain. When updating either or guest.go, rebuild and
verify the new proxy digest before updating proxyHash in runtime.mjs.

Pending device codes only exist in the running guest and sign-in UI. A saved
account in this browser skips device authorization. Retry sign-in keeps the
guest running. Cancel preserves a saved session. Use Disconnect or Forget
connection to remove it. Enable device code sign-in on the
ChatGPT account if required. Approve only a code you just requested on your
own device. One tab at a time can hold the session. Disconnect clears the local
copy. It does not revoke access at OpenAI.

Model discovery can refresh credentials. The worker saves the current guest
credentials after each lookup and stores the last successful model IDs in the
same IndexedDB record. On a temporary lookup failure, a restored session can
use its own saved list after two retries. Authorization failures never use that
list. A new sign-in starts with an empty list. Disconnect removes both.

The agent processes documents, prompts and model replies on the backend.
Browser OAuth credentials are encrypted at rest in IndexedDB with a local
non-exportable key. This does not protect against malicious same-origin scripts.
Runtime downloads and session restoration require browser storage. The worker
has no TeX mount and does not expose a host TCP listener.

## Routing

Serve /browser-codex/ from the frontend origin. Route /api/codex/* and
/api/agent/* to one backend process because outstanding replies are process-local.
Disable buffering and caching for agent streams.

The worker connects directly to wss://wisp.freewisp.org/ without an Overbranch
ticket. Allow this address in any connect-src policy. The guest uses TLS and
the worker permits only auth.openai.com and chatgpt.com on TCP port 443.
FreeWisp can observe client IPs, destinations, timing and traffic volumes.
See https://freewisp.org/ for usage rules and limits. Sessions expire after
two hours or 2 GiB. Interrupted requests may need a retry.

Before public distribution, review the provider's authorization for this use,
asset licenses, applicable notices and your deployment's data handling.

## Checks

    node docker/browser-codex/smoke.mjs
    node docker/browser-codex/browser.mjs
    BROWSER=firefox node docker/browser-codex/browser.mjs
    backend/.venv/bin/python -m pytest backend/tests/test_browser_codex.py
    bash docker/browser-codex/device-test.sh

Browser tests default to Chromium (override CHROMIUM if needed). Install
Playwright Firefox with `npx playwright install firefox` and set BROWSER=firefox
for either browser test. The offline smoke test posts JSON without a model and
checks that the guest reaches model validation. This catches missing POST bodies
on Firefox. Repackage the runtime after changing package.sh.

The device test
serves the app on loopback and requests a real challenge through FreeWisp, suppresses
the code and terminates before approval. The separate device.mjs probe tests
Unkernel's Node network backend. Neither probe submits a model request.

Requests default to low reasoning effort. Models with an explicit effort suffix use that effort.

## Interrupted replies

After text starts, 45 seconds without new text can trigger one replacement
request for the same agent step. Active search and reasoning phases suspend
that text timer. A dropped or malformed stream, empty completion, or HTTP
502–504 can also trigger the replacement, even before the first text arrives. The proxy buffers the new response, which may use additional
ChatGPT allowance. Only a completed reply reaches the editor. Stop, explicit
provider failures and requests near the ten-minute deadline skip recovery.

## Web search

ChatGPT Connect offers a Web search switch in Ask and Edit. It defaults to on
and remembers the choice per user in this browser. Turning it off omits the
search tool for every step and retry of the next prompt. When on, the model decides
when to send queries to a search provider. The prompt asks it to exclude
private material, but this is not a technical filter.

The first step that searches requests one lookup with a small search context.
Later steps in the same prompt reuse earlier replies and citation links.
If the model rejects the optional limits, the worker retries with basic search
and remembers the compatible format for that model until disconnection.

The editor collects citation links across agent steps for each reply. These
links reflect returned citations and may omit pages visited during research.
Support depends on the upstream model and account. The worker still only
connects to the existing OpenAI hosts.

Run `node --test docker/browser-codex/*.test.mjs` for offline protocol tests.
