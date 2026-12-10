"""The bridge to the real browser.

Owns the extension's WebSocket and turns it into an awaitable RPC surface:
`await bridge.request("observe")` blocks until the service worker answers with
what the live page actually reported. Every observation the loop reasons about
arrives through here -- there is no other source of page state.

A reconnect keeps the same session_id, so the extension dropping and coming
back mid-task is invisible to the loop apart from the pause.
"""
from __future__ import annotations

import asyncio
import contextvars
import uuid
from typing import Any, Dict, Optional

import re as _re
from pathlib import Path

from .config import BRIDGE_TIMEOUT_S
from .events import bus
from .schemas import Observation, now_iso


_BUILD_CACHE: Dict[str, Any] = {"mtime": None, "value": ""}


def _expected_sw_build() -> str:
    """The build id in the service worker on disk.

    Chrome keeps running the old worker until the extension is reloaded, and
    tab resolution -- the thing that decides which page the agent works on --
    lives there. Without this, a fix and a stale worker look identical from the
    server, which is how the same bug gets reported as unfixed three times.
    """
    path = Path(__file__).parent.parent / "public" / "agent-background.js"
    try:
        m = _re.search(r"const AGENT_SW_BUILD = '([^']+)'", path.read_text(encoding="utf-8"))
        return m.group(1) if m else ""
    except OSError:
        return ""


def _expected_build() -> str:
    """The build id in the content script on disk.

    Re-read when the file changes. Caching this for the life of the process
    made the staleness check lie in the worst possible direction: after a
    rebuild the server still remembered the OLD id and accused a correctly
    reloaded extension of being out of date.
    """
    path = Path(__file__).parent.parent / "public" / "agent-content.js"
    try:
        mtime = path.stat().st_mtime
    except OSError:
        return ""
    if _BUILD_CACHE["mtime"] != mtime:
        try:
            m = _re.search(r"const AGENT_BUILD = '([^']+)'", path.read_text(encoding="utf-8"))
            _BUILD_CACHE["value"] = m.group(1) if m else ""
            _BUILD_CACHE["mtime"] = mtime
        except OSError:
            return ""
    return str(_BUILD_CACHE["value"])


class BridgeError(RuntimeError):
    """The browser could not carry out the request, and said why."""


class BrowserBridge:
    def __init__(self) -> None:
        self._socket = None
        self._session_id: Optional[str] = None
        self._pending: Dict[str, asyncio.Future] = {}
        self._connected_at: Optional[str] = None
        self._connect_count = 0
        self._stale_warned = False
        # Which build of the service worker Chrome is actually running.
        self._sw_build = ""

    # -- connection ---------------------------------------------------------
    @property
    def connected(self) -> bool:
        return self._socket is not None

    @property
    def session_id(self) -> Optional[str]:
        return self._session_id

    def status(self) -> Dict[str, Any]:
        return {
            "connected": self.connected,
            "session_id": self._session_id,
            "connected_at": self._connected_at,
            "connect_count": self._connect_count,
            "sw_build": self._sw_build,
            "expected_sw_build": _expected_sw_build(),
            "pending_requests": len(self._pending),
        }

    async def attach(self, socket, session_id: str, sw_build: str = "") -> None:
        self._stale_warned = False
        if self._socket is not socket:
            self._fail_pending("browser reconnected mid-request")
        self._socket = socket
        self._session_id = session_id
        self._connected_at = now_iso()
        self._connect_count += 1
        self._sw_build = sw_build
        expected = _expected_sw_build()
        stale = bool(sw_build and expected and sw_build != expected)
        await bus.emit("WS_CONNECTED", {
            "session_id": session_id,
            "connect_count": self._connect_count,
            "sw_build": sw_build or "(this extension reports no build id)",
            "expected_sw_build": expected,
            "stale_service_worker": stale,
            "note": "reconnect resumes the same session" if self._connect_count > 1 else "first connection",
        })
        if stale or (expected and not sw_build):
            await bus.emit("ERROR", {
                "error": "Chrome is running an OLD service worker (%s) but the code on "
                         "disk is %r. Tab handling, navigation and screenshots all live "
                         "there, so those fixes are NOT active. Run `npm run build`, then "
                         "open chrome://extensions and press reload on Browser Agent."
                         % (repr(sw_build) if sw_build else "no build id at all",
                            expected),
                "stale_service_worker": True,
            })

    async def detach(self, socket) -> None:
        if self._socket is not socket:
            return
        self._socket = None
        self._fail_pending("browser disconnected mid-request")
        await bus.emit("WS_DISCONNECTED", {"session_id": self._session_id})

    def _fail_pending(self, reason: str) -> None:
        """Fail every in-flight request loudly rather than letting the loop hang."""
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_exception(BridgeError(reason))
        self._pending.clear()

    # -- inbound ------------------------------------------------------------
    def resolve(self, req_id: str, payload: Dict[str, Any]) -> None:
        fut = self._pending.pop(req_id, None)
        if fut is not None and not fut.done():
            fut.set_result(payload)

    # -- outbound RPC -------------------------------------------------------
    async def request(self, op: str, args: Optional[Dict[str, Any]] = None,
                      task_id: Optional[str] = None, timeout: Optional[float] = None) -> Dict[str, Any]:
        if self._socket is None:
            raise BridgeError(
                "the browser extension is not connected -- load the unpacked extension "
                "from dist/ and keep a normal http(s) tab open"
            )
        req_id = uuid.uuid4().hex[:12]
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self._pending[req_id] = fut
        message = {
            "v": 1,
            "type": "BRIDGE_REQUEST",
            "ts": now_iso(),
            "task_id": task_id,
            "step": 0,
            "seq": 0,
            "payload": {"req_id": req_id, "op": op, "args": args or {}},
        }
        try:
            await self._socket.send_json(message)
        except Exception as exc:  # noqa: BLE001
            self._pending.pop(req_id, None)
            raise BridgeError("could not reach the extension: %s" % exc) from exc

        try:
            result = await asyncio.wait_for(fut, timeout or BRIDGE_TIMEOUT_S)
        except asyncio.TimeoutError as exc:
            self._pending.pop(req_id, None)
            raise BridgeError("browser did not answer '%s' within %.0fs" % (op, timeout or BRIDGE_TIMEOUT_S)) from exc

        if not result.get("ok"):
            raise BridgeError(result.get("error") or ("browser refused '%s'" % op))
        return result.get("result", {})

    # -- typed helpers ------------------------------------------------------
    async def observe(self, task_id: Optional[str] = None, screenshot: bool = False,
                      tab_id: Optional[int] = None, privacy_mode: str = "balanced",
                      keep_terms: Optional[list] = None, visual_query: str = "") -> Observation:
        raw = await self.request("observe", {
            "screenshot": screenshot, "tab_id": tab_id,
            "privacy_mode": privacy_mode, "keep_terms": keep_terms or [],
            # What the current plan step is looking for, in plain English --
            # only used when a screenshot is also being taken this step. The
            # on-device CLIP pass scores DOM candidates against this text; it
            # is never sent anywhere off the machine.
            "visual_query": visual_query,
        }, task_id=task_id)
        obs = Observation.model_validate(raw)
        await self._warn_if_stale(obs, task_id)
        return obs

    async def _warn_if_stale(self, obs: Observation, task_id: Optional[str]) -> None:
        """Say plainly when Chrome is running an older content script.

        Every browser-side fix ships inside the extension, so an un-reloaded
        extension silently reproduces bugs that are already fixed on disk. That
        is indistinguishable from a broken agent unless somebody says it out
        loud, so: say it out loud, once per session.
        """
        expected = _expected_build()
        if not expected or not obs.agent_build or obs.agent_build == expected:
            return
        if self._stale_warned:
            return
        self._stale_warned = True
        await bus.emit("ERROR", {
            "error": "The Chrome extension is running an OLD content script "
                     "(build %r) but the code on disk is build %r. Browser-side "
                     "fixes are NOT active. Rebuild with `npm run build`, then "
                     "open chrome://extensions and press reload on Browser Agent."
                     % (obs.agent_build, expected),
            "stale_extension": True,
            "extension_build": obs.agent_build,
            "expected_build": expected,
        }, task_id=task_id)

    async def screenshot(self, task_id: Optional[str] = None,
                         tab_id: Optional[int] = None) -> Optional[str]:
        try:
            raw = await self.request("screenshot", {"tab_id": tab_id}, task_id=task_id)
            return raw.get("screenshot")
        except BridgeError:
            return None


_default_bridge = BrowserBridge()
_current_bridge: contextvars.ContextVar[BrowserBridge] = contextvars.ContextVar(
    "browser_agent_bridge", default=_default_bridge
)


def set_current_bridge(value: BrowserBridge):
    return _current_bridge.set(value)


def reset_current_bridge(token) -> None:
    _current_bridge.reset(token)


class _BrowserBridgeProxy:
    def __getattr__(self, name: str):
        return getattr(_current_bridge.get(), name)

    def __setattr__(self, name: str, value) -> None:
        setattr(_current_bridge.get(), name, value)


bridge = _BrowserBridgeProxy()
