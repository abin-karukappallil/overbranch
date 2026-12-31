"""Loopback-only integration fixture. Run via the browser test, never in production."""
import os
os.environ.update(ENABLE_CHATGPT_CONNECT="true", COLLAB_ALLOWED_ORIGINS="http://127.0.0.1:43127,http://localhost:3000")
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from routes.collab_routes import router, get_current_user_or_guest

app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=["http://127.0.0.1:43127","http://localhost:3000"], allow_methods=["POST"])
app.dependency_overrides[get_current_user_or_guest] = lambda: {"user_id":"test"}
router.routes[:] = [r for r in router.routes if r.path in ("/ws/codex-relay", "/api/codex/ticket")]
app.include_router(router)
