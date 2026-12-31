# Browser Codex (experimental)

Run `bash docker/browser-codex/build.sh` from the repository root with Node 22+,
npm, GNU tar, gzip, split, curl and sha256sum. Set `ENABLE_CHATGPT_CONNECT=true`
in the backend environment and start one backend worker. Docker Compose passes
the same flag to the image build. Rebuild after changing the flag. The generated
runtime is ignored by Git. No Linux installation is required on client devices.

Use HTTPS or localhost. In a signed-in editor, choose **Connect ChatGPT** from
the model selector or open **ChatGPT and API settings**. First setup loads
roughly 145 MB and allocates a 1 GiB guest. Enable device code sign-in on the
ChatGPT account if required. Approve only a code you just requested on your
own device. One tab at a time can hold the session. Disconnect clears the local
copy. It does not revoke access at OpenAI.

The agent processes documents, prompts and model replies on the backend.
Browser OAuth credentials are encrypted at rest in IndexedDB with a local
non-exportable key. This does not protect against malicious same-origin scripts.
Runtime downloads and session restoration require browser storage. The worker
has no TeX mount and does not expose a host TCP listener.

## Routing

Serve /browser-codex/ from the frontend origin. Route /ws/codex-relay with
WebSocket upgrades and /api/codex/* and /api/agent/* to the same backend
process. Disable response buffering and caching for agent streams. Set
COLLAB_ALLOWED_ORIGINS to the exact frontend origin(s). Tickets and outstanding
replies are process-local. Do not use a load-balanced deployment without shared
state. Cloudflare can proxy WSS to this backend. No Cloudflare account,
DNS records, tunnel or external Wisp server are provisioned by the build.

Before public distribution, review the provider's authorization for this use,
asset licenses, applicable notices and your deployment's data handling.

## Checks

    node docker/browser-codex/smoke.mjs
    node docker/browser-codex/browser.mjs
    backend/.venv/bin/python -m pytest backend/tests/test_browser_codex.py
    bash docker/browser-codex/device-test.sh

Browser tests use Chromium (override CHROMIUM if needed). The device test
starts an isolated loopback fixture on ports 43127 and 43128 with a simulated
Overbranch user. It requests a real challenge through the relay, suppresses
the code and terminates before approval. The separate device.mjs probe tests
Unkernel's Node network backend. Neither probe submits a model request.
