"""Durable background-job polling with cooperative shutdown."""
from __future__ import annotations

import asyncio
import logging

logger = logging.getLogger("aegis.background_jobs")
_task: asyncio.Task | None = None
_stopping: asyncio.Event | None = None


async def _loop(stopping: asyncio.Event) -> None:
    from app.services.knowledge_revisions import dispatch_due_sources
    from app.services.job_queue import dispatch_job, due_job_ids

    while not stopping.is_set():
        try:
            for job_id in await asyncio.to_thread(due_job_ids):
                await dispatch_job(job_id)
            await dispatch_due_sources()
        except Exception:
            logger.exception("Background dispatch tick failed")
        try:
            await asyncio.wait_for(stopping.wait(), timeout=15)
        except TimeoutError:
            pass


def start_background_worker() -> None:
    global _task, _stopping
    if _task is not None and not _task.done():
        return
    _stopping = asyncio.Event()
    _task = asyncio.create_task(_loop(_stopping), name="aegis-background-jobs")


async def stop_background_worker() -> None:
    global _task, _stopping
    task = _task
    if task is None:
        return
    if _stopping is not None:
        _stopping.set()
    try:
        await task
    except asyncio.CancelledError:
        pass
    finally:
        _task = None
        _stopping = None
