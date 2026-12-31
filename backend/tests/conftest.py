import asyncio
import logging

import pytest

from app.config import settings
from app.db import models  # noqa: F401 — register tables before create_all
from app.db.database import Base, SessionLocal, engine
from app.http_client import shutdown_http_client, startup_http_client
from app.services.graph_defaults import wrap_graph_with_trigger_end

logger = logging.getLogger("aegis.tests.conftest")

# The app no longer calls Base.metadata.create_all on startup (Alembic owns the
# schema). Relax the startup migration gate under test so the TestClient
# lifespan does not refuse to boot before this fixture has migrated the DB.
# PostgreSQL runs use the real Alembic schema, so there the gate stays strict.
_ON_POSTGRESQL = engine.dialect.name == "postgresql"
settings.migration_check_strict = _ON_POSTGRESQL
# Tests opt into sampling explicitly rather than making background judge calls.
settings.online_eval_sample_rate = 0.0


def pytest_addoption(parser):
    parser.addoption(
        "--fail-on-skip",
        action="store_true",
        help="Fail the session if any selected test is skipped or xfailed.",
    )


def pytest_collection_modifyitems(items):
    if _ON_POSTGRESQL:
        return
    skip = pytest.mark.skip(reason="requires a PostgreSQL DATABASE_URL")
    for item in items:
        if item.get_closest_marker("postgresql"):
            item.add_marker(skip)


def _skipped(reporter) -> list:
    return reporter.getreports("skipped") + reporter.getreports("xfailed")


@pytest.hookimpl(tryfirst=True)
def pytest_sessionfinish(session, exitstatus):
    # An empty selection already fails: pytest exits 5 when nothing is collected.
    if exitstatus != pytest.ExitCode.OK or not session.config.getoption("--fail-on-skip"):
        return
    reporter = session.config.pluginmanager.get_plugin("terminalreporter")
    if _skipped(reporter):
        reporter.write_line("\n--fail-on-skip: selected tests were skipped or xfailed", red=True)
        session.exitstatus = pytest.ExitCode.TESTS_FAILED


def _stamp_alembic_head() -> None:
    """Stamp the DB at Alembic head so the startup migration gate sees it current.

    The app no longer calls create_all; startup gates on the DB being at head.
    Under SQLite the historical migrations render some UUID columns with a type
    affinity SQLite mishandles on round-trip, so the harness builds the schema
    from the models (create_all — the sanctioned option) and then stamps the
    Alembic version so the gate is satisfied. The full migration chain is
    verified separately against a clean database.
    """
    from pathlib import Path

    try:
        from alembic import command
        from alembic.config import Config

        backend_dir = Path(__file__).resolve().parents[1]
        cfg = Config(str(backend_dir / "alembic.ini"))
        cfg.set_main_option("script_location", str(backend_dir / "alembic"))
        cfg.set_main_option("sqlalchemy.url", settings.database_url)
        command.stamp(cfg, "head")
    except Exception as exc:  # noqa: BLE001 — stamping is best-effort for the gate
        logger.warning("Alembic stamp failed (startup gate may reject boot): %s", exc)


@pytest.fixture(scope="session", autouse=True)
def setup_database():
    # Alembic owns the schema in production, but SQLite tests build it from the
    # models (create_all) to avoid SQLite-only UUID affinity artifacts in the
    # historical migrations. We stamp Alembic head so the startup gate passes.
    # On PostgreSQL, create_all or a stamp would hide missing migrations.
    if not _ON_POSTGRESQL:
        Base.metadata.create_all(bind=engine)
        _stamp_alembic_head()
    yield


@pytest.fixture(scope="session", autouse=True)
def init_http_client():
    asyncio.run(startup_http_client())
    yield
    asyncio.run(shutdown_http_client())


@pytest.fixture(scope="session", autouse=True)
def _enter_app_lifespan(setup_database):
    """Run the FastAPI lifespan once so startup/shutdown paths execute.

    Module-level ``TestClient(app)`` calls never enter the lifespan context,
    leaving ``run_startup_tasks`` (migration gate, tracing init), the
    schedule worker, the event listener, orphaned-run resume, and queued-job
    redispatch unexercised. Entering it here covers those paths for the
    whole session while per-module clients keep issuing requests untouched.
    Worker/scheduler starts are idempotent (running-task guards) and the
    listener is a SQLite no-op, so no background threads leak into tests —
    and shutdown hooks (worker/scheduler/listener/executor/http/tracing)
    run once at session end.
    """
    from fastapi.testclient import TestClient

    from app.main import app as _app

    with TestClient(_app):
        yield


@pytest.fixture(autouse=True)
def _reset_rate_limit_buckets():
    """Function-scoped reset of the in-process rate limiter.

    Auth-enabled endpoints (playground, event webhooks, annotation,
    draft-eval-suite) share `rate_limit._buckets` across the whole TestClient
    process; without a per-test reset, bucket counts accumulate and later
    tests order-dependently receive 429s. Mirrors what a fresh worker process
    looks like — the limiter is a process-local sliding window, not durable
    state.
    """
    _clear_rate_buckets()
    yield
    _clear_rate_buckets()


def _clear_rate_buckets() -> None:
    """Clear every process-local sliding-window limiter we know about."""
    from app.services import rate_limit
    rate_limit._buckets.clear()
    for mod_name in ("app.services.assist", "app.services.node_test"):
        try:
            mod = __import__(mod_name, fromlist=["_rate_buckets"])
            buckets = getattr(mod, "_rate_buckets", None)
            if isinstance(buckets, dict):
                buckets.clear()
        except Exception as exc:  # noqa: BLE001 — convention-named dict may move
            logger.warning("Could not reset rate buckets in %s: %s", mod_name, exc)


@pytest.fixture(autouse=True)
def _truncate_tables():
    """Delete all rows after each test so fixtures and writes can't leak.

    The suite shares one test.db and the schema is created once per session,
    so without this, rows inserted by an earlier test (workflows, runs,
    annotations, …) are visible to later tests. ``sorted_tables`` gives a
    dependency-safe order; deleting in reverse respects FK direction.
    """
    yield
    session = SessionLocal()
    try:
        for table in reversed(Base.metadata.sorted_tables):
            session.execute(table.delete())
        session.commit()
    except Exception:  # noqa: BLE001 — cleanup must not mask the test result
        session.rollback()
        logger.exception("Post-test table cleanup failed")
    finally:
        session.close()


def valid_graph(nodes: list, edges: list | None = None, **kwargs) -> dict:
    """Build a graph that satisfies Trigger → … → End validation."""
    return wrap_graph_with_trigger_end(nodes, edges or [], **kwargs)