"""Keep app startup from reading the database in the background during tests.

Entering `with TestClient(server.app)` runs the startup hook, which on a
non-Vercel machine starts a thread that reads the history and the pool. That
thread outlives its test: it reads the real database named in .env, and its
requests can land in a later test's mocked client and be counted as that
test's own. The startup hook itself is covered in test_server_day.py.
"""
import pytest

from src import server


@pytest.fixture(autouse=True)
def _no_background_cache_warm(monkeypatch):
    monkeypatch.setattr(server, "_start_cache_warm", lambda: None)
