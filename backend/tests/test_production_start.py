"""Boot the app with ``fastapi run``, as FastAPI-native hosts do.

``uvicorn app.main:app`` starts without the FastAPI CLI, so only this path
notices when requirements.txt loses the ``fastapi[standard]`` extra.
"""

import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
BOOT_TIMEOUT_SECONDS = 90


def _env(db_path: Path) -> dict[str, str]:
    return {
        **os.environ,
        "DATABASE_URL": f"sqlite:///{db_path}",
        "MIGRATION_CHECK_ENABLED": "true",
        "MIGRATION_CHECK_STRICT": "true",
    }


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _start(env: dict[str, str], port: int, log) -> subprocess.Popen:
    return subprocess.Popen(
        [sys.executable, "-m", "fastapi", "run", "--host", "127.0.0.1", "--port", str(port)],
        cwd=BACKEND_DIR,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
    )


def _stop(process: subprocess.Popen) -> None:
    process.terminate()
    try:
        process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def test_fastapi_run_serves_health_on_a_migrated_database(tmp_path):
    env = _env(tmp_path / "migrated.db")
    subprocess.run(
        [sys.executable, "-m", "alembic", "upgrade", "head"],
        cwd=BACKEND_DIR,
        env=env,
        check=True,
        capture_output=True,
    )
    port = _free_port()
    log_path = tmp_path / "server.log"
    health = None
    with log_path.open("w") as log:
        process = _start(env, port, log)
        try:
            deadline = time.monotonic() + BOOT_TIMEOUT_SECONDS
            while health is None and process.poll() is None and time.monotonic() < deadline:
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as response:
                        health = json.load(response)
                except (urllib.error.URLError, OSError):
                    time.sleep(0.25)
        finally:
            _stop(process)

    assert health is not None, log_path.read_text()[-3000:]
    assert health["status"] == "ok"
    assert health["database_ok"] is True


def test_fastapi_run_refuses_an_unmigrated_database(tmp_path):
    log_path = tmp_path / "server.log"
    with log_path.open("w") as log:
        process = _start(_env(tmp_path / "empty.db"), _free_port(), log)
        try:
            exit_code = process.wait(timeout=BOOT_TIMEOUT_SECONDS)
        finally:
            _stop(process)

    assert exit_code != 0
    assert "MigrationsBehindError" in log_path.read_text()
