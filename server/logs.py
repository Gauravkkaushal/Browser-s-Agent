"""Operational logging for the brain.

The hash-chained audit trail (``events.py``) records what the agent did for the user.
This module records how the server itself behaved: dropped sockets, provider failures,
crashed tasks. Output goes to stderr, one line per event; set ``LOG_FORMAT=json`` for
JSON lines and ``LOG_LEVEL`` to change verbosity.

Nothing here may log page content, observations or credentials: only ids, counts,
provider names and exception types/messages from our own code.
"""
from __future__ import annotations

import json
import logging
import os
import sys

_CONFIGURED = False


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {
            "time": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname.lower(),
            "logger": record.name,
            "msg": record.getMessage(),
        }
        if record.exc_info:
            entry["exc"] = self.formatException(record.exc_info).splitlines()[-1]
        return json.dumps(entry)


def setup() -> None:
    global _CONFIGURED
    if _CONFIGURED:
        return
    _CONFIGURED = True
    handler = logging.StreamHandler(sys.stderr)
    if os.getenv("LOG_FORMAT", "").lower() == "json":
        handler.setFormatter(_JsonFormatter())
    else:
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-7s %(name)s: %(message)s", "%H:%M:%S"))
    root = logging.getLogger("netrashield")
    root.addHandler(handler)
    root.setLevel(os.getenv("LOG_LEVEL", "INFO").upper())
    root.propagate = False


def get(name: str) -> logging.Logger:
    return logging.getLogger(f"netrashield.{name}")
