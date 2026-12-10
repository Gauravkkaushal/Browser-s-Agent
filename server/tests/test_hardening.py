"""Regressions in the parts that decide where secrets may go."""
from __future__ import annotations

import asyncio
import time

import pytest
from fastapi.testclient import TestClient

from server import events
from server.browser_bridge import BridgeError, BrowserBridge
from server.main import app
from server.policy import evaluate
from server.runtime import IDLE_SESSION_S, RuntimeManager
from server.schemas import ActionProposal, InteractiveElement, Observation
from server.vault import Vault, VaultError

TOKEN = "T" * 43


@pytest.fixture
def vault(tmp_path):
    path = tmp_path / "credentials.json"
    path.write_text('{"lms": {"match_url": "lms.kiet.edu", "fields": {"password": "pw"}}}', encoding="utf-8")
    return Vault(path)


@pytest.mark.parametrize("url", ["https://lms.kiet.edu/login", "https://www.lms.kiet.edu/"])
def test_a_credential_fills_on_its_own_site(vault, url):
    assert vault.resolve("lms.password", url) == "pw"


@pytest.mark.parametrize("url", [
    "https://evil.example/?next=lms.kiet.edu",
    "https://evil.example/lms.kiet.edu",
    "https://lms.kiet.edu.evil.example/",
    "https://notlms.kiet.edu/",
    "https://lms.kiet.edu@evil.example/",
])
def test_a_credential_never_fills_on_a_lookalike(vault, url):
    with pytest.raises(VaultError):
        vault.resolve("lms.password", url)


def test_a_binding_with_a_scheme_port_and_path_is_honoured(tmp_path):
    path = tmp_path / "c.json"
    path.write_text('{"a": {"match_url": "http://127.0.0.1:8787/fixtures/", "fields": {"p": "x"}}}', encoding="utf-8")
    v = Vault(path)
    assert v.resolve("a.p", "http://127.0.0.1:8787/fixtures/login") == "x"
    for url in ("http://127.0.0.1:9999/fixtures/login", "http://127.0.0.1:8787/other"):
        with pytest.raises(VaultError):
            v.resolve("a.p", url)


@pytest.mark.parametrize("host, status", [("203.0.113.9", 403), ("127.0.0.1", 200)])
def test_the_vault_is_only_reachable_from_this_machine(host, status):
    client = TestClient(app, client=(host, 1234))
    assert client.get("/credentials", headers={"Authorization": "Bearer " + TOKEN}).status_code == status


def _keypress(combo, element):
    action = ActionProposal.model_validate(
        {"action": "keypress", "target": {"element_id": "e1"}, "params": {"key_combo": combo}})
    return evaluate(action, Observation(url="https://mail.example/", interactive_elements=[element])).decision


def test_ctrl_enter_needs_the_same_approval_as_enter():
    box = InteractiveElement(eid="e1", role="textbox", name="Message Body", is_editable=True)
    assert _keypress("Enter", box) == _keypress("ctrl+enter", box) == "confirm"


def test_enter_on_a_send_button_is_a_click_on_it():
    assert _keypress("Enter", InteractiveElement(eid="e1", role="button", name="Send")) == "confirm"


def test_concurrent_audit_lines_still_verify(tmp_path, monkeypatch):
    monkeypatch.setattr(events, "AUDIT_DIR", tmp_path)

    async def run():
        bus = events.EventBus()
        await asyncio.gather(*(bus.emit("X", {"i": i}, task_id="t_audit") for i in range(200)))
        await asyncio.get_running_loop().shutdown_default_executor()

    asyncio.run(run())
    assert events.verify_audit_chain("t_audit") == {
        "ok": True, "lines": 200, "head_hash": events.verify_audit_chain("t_audit")["head_hash"]}


def test_a_reconnect_fails_the_requests_the_old_socket_was_carrying():
    class Socket:
        async def send_json(self, _msg):
            pass

    async def run():
        bridge = BrowserBridge()
        await bridge.attach(Socket(), "s")
        pending = asyncio.create_task(bridge.request("observe"))
        await asyncio.sleep(0)
        await bridge.attach(Socket(), "s")
        with pytest.raises(BridgeError, match="reconnected"):
            await asyncio.wait_for(pending, 1)

    asyncio.run(run())


def test_idle_sessions_are_dropped():
    manager = RuntimeManager()
    manager.get("A" * 43).last_seen = time.monotonic() - IDLE_SESSION_S - 1
    manager.get("B" * 43)
    assert manager.session_count == 1
