"""Browser origins allowed to call the local brain."""
from fastapi.testclient import TestClient

from server.main import app

client = TestClient(app)


def preflight(origin: str):
    return client.options("/health", headers={"Origin": origin, "Access-Control-Request-Method": "GET"})


def test_extension_and_localhost_origins_are_allowed():
    for origin in ("chrome-extension://abcdefghijklmnopabcdefghijklmnop", "http://127.0.0.1:8787", "http://localhost:5173"):
        r = preflight(origin)
        assert r.headers.get("access-control-allow-origin") == origin, origin


def test_other_websites_are_refused():
    for origin in ("https://evil.example", "http://localhost.evil.example", "chrome-extension://short"):
        assert "access-control-allow-origin" not in preflight(origin).headers, origin
