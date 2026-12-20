"""Keep routine HTTP traffic from obscuring application events and failures."""

import logging
import os


class PresenceAccessFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        if os.getenv("COLLAB_DEBUG", "0").strip().lower() in ("1", "true", "yes"):
            return True
        args = record.args
        if record.levelno > logging.INFO or not isinstance(args, tuple) or len(args) != 5:
            return True
        _client, _method, path, _version, status = args
        return not (
            isinstance(path, str)
            and path.split("?", 1)[0] == "/api/collab/presence"
            and isinstance(status, int)
            and 200 <= status < 300
        )


def configure_logging() -> None:
    level = getattr(logging, os.getenv("HTTP_LOG_LEVEL", "WARNING").strip().upper(), logging.WARNING)
    if not isinstance(level, int):
        level = logging.WARNING
    for name in ("httpx", "httpx2", "httpcore"):
        logging.getLogger(name).setLevel(level)
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(item, PresenceAccessFilter) for item in access.filters):
        access.addFilter(PresenceAccessFilter())
