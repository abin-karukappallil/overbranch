<div align="center">

<img width="80" height="80" alt="OverBranch Logo" src="https://github.com/user-attachments/assets/f59b468a-5687-4778-b7a0-94a956b18e28" />

# OverBranch

**The Open-Source, Self-Hosted Agentic LaTeX Studio**

*Lightning-fast local TeX compilation, autonomous AI reasoning & edits, reverse PDF-to-LaTeX engineering, and real-time multi-user collaboration.*

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981.svg" alt="MIT License" /></a>
  <a href="https://nextjs.org/"><img src="https://img.shields.io/badge/Next.js-15-090d16?logo=nextdotjs&logoColor=white" alt="Next.js 15" /></a>
  <a href="https://fastapi.tiangolo.com/"><img src="https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=white" alt="FastAPI" /></a>
  <a href="docker-compose.yml"><img src="https://img.shields.io/badge/Docker-Ready-2496ED?logo=docker&logoColor=white" alt="Docker Ready" /></a>
  <a href="https://github.com/abin-karukappallil/overbranch/pulls"><img src="https://img.shields.io/badge/PRs-welcome-10b981.svg" alt="PRs Welcome" /></a>
</p>

<p align="center">
  <a href="#overview">Overview</a> &bull;
  <a href="#features">Features</a> &bull;
  <a href="#docker-deployment">Docker Deployment</a> &bull;
  <a href="#local-development">Local Development</a> &bull;
  <a href="#license">License</a>
</p>

</div>

---

## Overview

<div align="center">

[![OverBranch Walkthrough](./public/demo.gif)](./public/demo.md)

<p align="center"><sub>Click preview to open the high-definition video with audio (<code>public/demo.mp4</code>).</sub></p>

</div>

OverBranch provides unlimited local TeX compilation without cloud queue restrictions, an integrated agentic AI copilot for document generation and syntax repair, and collaborative real-time editing with live multi-cursor presence.

---

## Features

- **Instant TeX Compilation**: Real-time PDF compilation via `pdflatex` and `latexmk` with an instant fallback renderer.
- **Built-in AI Copilot**: Autonomous LaTeX edits, document generation, and syntax repairs powered by your configured primary and fallback model endpoints.
- **Real-Time Collaboration**: Seamless multi-user co-authoring with live cursor presence and automatic document synchronization.
- **PDF to LaTeX Reverse Importer**: Decompiles existing PDFs into clean, compilable LaTeX—extracting text, fonts, colors, layout structures, and figures with per-page fidelity scoring.
- **Asset Manager**: Asset uploads and management with an inline preview modal and copyable LaTeX snippets.
- **Responsive Workspace**: Adaptive collapsible layout optimized for desktop, tablet, and mobile authoring.
- **Self-Contained Container**: Zero external cloud dependency. Fully containerized and deployable to standard Linux, macOS, or Windows environments.

---

## Docker Deployment

Deploy OverBranch locally or on a server using Docker Compose:

```bash
# On a fresh Azure VM
sudo git clone https://github.com/overbranch/overbranch.git /opt/overbranch/app
# Configure .env once on the VM
sudoedit /opt/overbranch/app/.env
sudo -nH bash /opt/overbranch/app/docker/deploy-server.sh
```

Production deploys run in `overbranch/overbranch` on pushes to `main` or when manually dispatched from `main`. Enable GitHub Actions on the organization repository and use the existing GitHub secrets `EC2_HOST`, `EC2_USER` (non-root SSH login), `EC2_SSH_KEY`, and optional `EC2_PORT` (defaults to 22). Each falls back to its corresponding Azure secret (`AZURE_VM_IP`, `AZURE_VM_USERNAME`, `AZURE_VM_SSH_KEY`, `AZURE_VM_PORT`). Deployment reads the existing `/opt/overbranch/app/.env` and never replaces it. Keep GitHub Actions disabled on `abin-karukappallil/overbranch` in **Settings → Actions → General**.

The SSH account needs passwordless sudo for deployment. Verify access as that account with `sudo -nH bash -c 'cd /opt/overbranch/app && git status --short && docker compose version'`. The workflow runs repository code as root, so restrict access to the deployment key and protect `main`.

The workflow fetches the organization repository's `main` branch on the VM and runs the same script over SSH. The first run builds the TeX Live and font image. Later runs reuse the local `overbranch-texlive:2026.1` tag and rebuild the application. No Docker Hub repository or login is required for the OverBranch images.

| Service | Endpoint |
| :--- | :--- |
| **Web Workspace** | `http://localhost:3000` |
| **FastAPI Engine** | `http://localhost:8000` |

Configure the primary model and optional fallback in `.env`. The primary uses
the OpenAI Responses API (`POST /responses`). The optional fallback uses Chat
Completions (`POST /chat/completions`). Supply each API root including its version
prefix. The SDK appends the endpoint path. ChatGPT Connect uses the browser
proxy’s `/v1/responses` endpoint and stays outside the server fallback chain.
Both Responses paths send `store: false` and include history on each request.

```dotenv
LLM_BASE_URL="https://primary.example/v1"
LLM_API_KEY="your-primary-key"
LLM_MODEL="primary-model"

LLM_FALLBACK_BASE_URL="https://fallback.example/v1"
LLM_FALLBACK_API_KEY="your-fallback-key"
LLM_FALLBACK_MODEL="fallback-model"
```

Leave all three fallback values empty to use only the primary. The agent, PDF
conversion, and file analysis share this configuration. Each request gets up to
five attempts with the same configured primary model before moving to
the fallback, using its own credentials and model. Set `LLM_PRIMARY_ATTEMPTS=5`
to control this budget, including the initial request. Retries wait 1, 2, 4, and
8 seconds and stop immediately on cancellation. Each new call gets this budget,
including diagram generation; cooldown cannot skip it. `LLM_CHAIN_CYCLES` defaults
to one pass and enables additional passes when increased.
The editor also lists models discovered through ChatGPT Connect. Server requests try
the primary first, even if the client sends a previous fallback model name. These
settings stay on the server.
Replace previous AI settings with the six variables above; earlier variable names
are no longer read.

For long LaTeX documents, set `LLM_REASONING_EFFORT=medium` on a primary that
supports reasoning. Set `LLM_FALLBACK_REASONING_EFFORT` independently or leave
either setting blank to use that endpoint's default.

`LLM_AGENT_MAX_TOKENS=32768` gives every authoring request the same allowance
for reasoning and final text, including later edits and diagram generation.
Choose a value both endpoints accept. The app reserves at least half of
`LLM_CONTEXT_WINDOW` for input. For slower models, `LLM_ATTEMPT_WALL_CAP=1200`
allows 20 minutes per attempt while the idle timeout still detects stalled streams.

When an agent tool call reaches the output limit, the agent can request up to
eight continuations. It assembles the complete reply locally, sending just the
end of the draft back to the model if the draft outgrows the input window.
Incomplete edits are retried in smaller sections before any changes are applied.
If reasoning leaves no answer at all, the router logs `output_limit`. On small
requests it can double the next primary attempt's allowance up to 8,192 tokens
without reducing larger budgets or changing the fallback's allowance.

After editing production `.env`, run
`docker compose up -d --force-recreate overbranch` to reload it without rebuilding
the image. For a backend running directly, restart the backend process.

Successful collaboration heartbeats and HTTP client request logs are quiet by
default. Set `COLLAB_DEBUG=1` and `HTTP_LOG_LEVEL=INFO` to inspect that traffic.

---

## Local Development

### 1. Frontend (Next.js)
```bash
bun install
bun dev
```

### 2. Backend (FastAPI Python Engine)
```bash
cd backend
python -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn main:app --host 0.0.0.0 --port 8000 --reload
```

The PDF importer requires TeX Live with `pdflatex` and `pdftoppm` (`poppler-utils`):

- **Debian / Ubuntu**: `sudo apt install texlive-latex-extra texlive-pictures texlive-fonts-recommended poppler-utils`
- **Arch Linux**: `sudo pacman -S texlive-latexextra texlive-pictures poppler`

To run backend tests:
```bash
cd backend && pytest tests/test_pdf2latex_*.py -v
```

---

## License

Distributed under the [MIT License](LICENSE).
