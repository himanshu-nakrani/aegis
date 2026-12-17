import json
from datetime import datetime
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session

from app.auth.deps import get_current_user_id
from app.db.database import get_db
from app.services.observability_events import stream_observability_events
from app.services.dataset_service import error_signature
from app.services.observability_service import (
    build_dashboards,
    build_guardrail_violations,
    build_overview,
    build_quality,
    build_recent_runs_page,
    build_summary,
    build_trust,
    search_traces,
)

router = APIRouter(prefix="/api/observability", tags=["observability"])


@router.get("/summary")
def observability_summary(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return build_summary(db, user_id)


@router.get("/overview")
def observability_overview(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return build_overview(db, user_id)


@router.get("/quality")
def observability_quality(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    return build_quality(db, user_id)


@router.get("/trust")
def observability_trust(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    """Unified Trust surface: eval / guardrail / failure / cost / latency SLOs
    over one consistent recent-run window (see build_trust)."""
    return build_trust(db, user_id)


@router.get("/violations")
def observability_violations(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    """Guardrail violation drill-down: events by type + a recent violation log."""
    return build_guardrail_violations(db, user_id)


@router.get("/runs")
def observability_runs(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    limit: int = Query(default=20, ge=1, le=100),
    search: str | None = Query(default=None, max_length=200),
    run_filter: Literal["all", "failed", "running"] = Query(default="all", alias="filter"),
):
    runs, has_more = build_recent_runs_page(
        db, user_id, limit=limit, search=search, run_filter=run_filter
    )
    return {"recent_runs": runs, "has_more": has_more}


@router.get("/errors")
def observability_errors(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    limit: int = Query(default=200, ge=10, le=1000),
):
    """Failure clusters: recent failed runs grouped by normalized error signature."""
    from app.db import models as _models

    rows = (
        db.query(_models.WorkflowRun, _models.Workflow.name, _models.Workflow.id)
        .join(_models.WorkflowVersion, _models.WorkflowRun.workflow_version_id == _models.WorkflowVersion.id)
        .join(_models.Workflow, _models.WorkflowVersion.workflow_id == _models.Workflow.id)
        .filter(_models.Workflow.user_id == user_id, _models.WorkflowRun.status == "failed")
        .order_by(_models.WorkflowRun.created_at.desc())
        .limit(limit)
        .all()
    )
    clusters: dict[str, dict] = {}
    for run, workflow_name, workflow_id in rows:
        signature = error_signature(run.final_output)
        entry = clusters.setdefault(
            signature,
            {"signature": signature, "count": 0, "workflows": set(), "last_seen": None, "sample_run_id": str(run.id), "members": []},
        )
        entry["count"] += 1
        entry["workflows"].add(workflow_name)
        entry["members"].append({"run_id": str(run.id), "workflow_id": str(workflow_id), "workflow_name": workflow_name})
        seen = run.created_at.isoformat() if run.created_at else None
        if seen and (entry["last_seen"] is None or seen > entry["last_seen"]):
            entry["last_seen"] = seen
            entry["sample_run_id"] = str(run.id)
    result = sorted(clusters.values(), key=lambda c: c["count"], reverse=True)
    for cluster in result:
        cluster["workflows"] = sorted(cluster["workflows"])[:5]
    return {"clusters": result[:20], "failed_runs_scanned": len(rows)}


class InsightQueueRequest(BaseModel):
    signature: str = Field(min_length=8, max_length=64)


@router.get("/insights")
def observability_insights(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    limit: int = Query(default=200, ge=10, le=1000),
):
    from app.services.trace_insights import trace_insights

    return trace_insights(db, user_id, limit=limit)


@router.post("/insights/queue")
def queue_insight(
    payload: InsightQueueRequest,
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
):
    from app.db import models
    from app.services.annotation import enqueue_run
    from app.services.trace_insights import trace_insights

    report = trace_insights(db, user_id)
    match = next((item for item in report["patterns"] if item["signature"] == payload.signature), None)
    if match is None:
        raise HTTPException(status_code=404, detail="No matching output pattern")
    queued = 0
    already = 0
    for member in match["members"]:
        run = db.query(models.WorkflowRun).filter(models.WorkflowRun.id == UUID(member["run_id"])).first()
        if run is None:
            continue
        _task, created = enqueue_run(db, run, user_id, source="insight")
        if created:
            queued += 1
        else:
            already += 1
    db.commit()
    return {"queued": queued, "already": already}


def _parse_iso_date(value: str | None, field: str) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(
            status_code=400, detail=f"Invalid {field} (expected ISO 8601)"
        ) from exc


@router.get("/dashboards")
def observability_dashboards(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    status: str | None = Query(default=None),
    workflow_id: UUID | None = Query(default=None),
    start_date: str | None = Query(default=None, description="ISO 8601 start of window"),
    end_date: str | None = Query(default=None, description="ISO 8601 end of window"),
):
    """Dimension breakdowns (by workflow / node_type / model) + latency p50/p95/p99.

    Filters (status / workflow_id / start_date / end_date) are URL-persistable.
    """
    return build_dashboards(
        db,
        user_id,
        status=status,
        workflow_id=workflow_id,
        start_date=_parse_iso_date(start_date, "start_date"),
        end_date=_parse_iso_date(end_date, "end_date"),
    )


@router.get("/spans")
def observability_spans(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    source: str = Query(default="all", description="all|spans|llm_calls"),
    workflow_id: UUID | None = Query(default=None),
    run_id: UUID | None = Query(default=None),
    node_id: str | None = Query(default=None),
    kind: str | None = Query(default=None, description="node|agent_step|tool_call|llm_call|guardrail|eval"),
    status: str | None = Query(default=None),
    model: str | None = Query(default=None, description="substring, case-insensitive"),
    min_latency_ms: int | None = Query(default=None, ge=0),
    max_latency_ms: int | None = Query(default=None, ge=0),
    min_tokens: int | None = Query(default=None, ge=0),
    max_tokens: int | None = Query(default=None, ge=0),
    start_date: str | None = Query(default=None, description="ISO 8601 window start"),
    end_date: str | None = Query(default=None, description="ISO 8601 window end"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
):
    """Cross-run span/LLM-call search — the filter the per-run trace lacks.

    Returns normalized rows over run_spans + llm_calls (see search_traces
    for filter semantics); ``record`` says which table a hit came from.
    """
    try:
        return search_traces(
            db,
            user_id,
            source=source,
            workflow_id=workflow_id,
            run_id=run_id,
            node_id=node_id,
            kind=kind,
            status=status,
            model=model,
            min_latency_ms=min_latency_ms,
            max_latency_ms=max_latency_ms,
            min_tokens=min_tokens,
            max_tokens=max_tokens,
            since=_parse_iso_date(start_date, "start_date"),
            until=_parse_iso_date(end_date, "end_date"),
            limit=limit,
            offset=offset,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/costs")
def observability_costs(
    db: Session = Depends(get_db),
    user_id: UUID = Depends(get_current_user_id),
    limit: int = Query(default=500, ge=50, le=2000),
):
    """Cost + latency operational view computed from recent runs."""
    from app.db import models as _models

    rows = (
        db.query(
            _models.WorkflowRun.metrics_json,
            _models.WorkflowRun.status,
            _models.Workflow.name,
            _models.WorkflowVersion.version_number,
        )
        .join(_models.WorkflowVersion, _models.WorkflowRun.workflow_version_id == _models.WorkflowVersion.id)
        .join(_models.Workflow, _models.WorkflowVersion.workflow_id == _models.Workflow.id)
        .filter(_models.Workflow.user_id == user_id)
        .order_by(_models.WorkflowRun.created_at.desc())
        .limit(limit)
        .all()
    )
    latencies: list[int] = []
    total_cost: float | None = 0.0
    total_tokens = 0
    by_workflow: dict[str, dict] = {}
    version_evals: dict[str, dict[int, list[float]]] = {}
    for metrics, status, name, version_number in rows:
        metrics = metrics or {}
        lat = metrics.get("latency_ms")
        if isinstance(lat, (int, float)):
            latencies.append(int(lat))
        cost = metrics.get("total_cost_usd")
        wf = by_workflow.setdefault(name, {"workflow": name, "runs": 0, "cost_usd": 0.0, "failures": 0})
        wf["runs"] += 1
        if status == "failed":
            wf["failures"] += 1
        tokens = metrics.get("total_tokens")
        if isinstance(cost, (int, float)):
            if total_cost is not None:
                total_cost += float(cost)
            if wf["cost_usd"] is not None:
                wf["cost_usd"] = round(wf["cost_usd"] + float(cost), 6)
        elif metrics.get("pricing_status") == "unpriced" or tokens:
            total_cost = None
            wf["cost_usd"] = None
        if isinstance(tokens, (int, float)):
            total_tokens += int(tokens)
        eval_score = metrics.get("eval_aggregate")
        if isinstance(eval_score, (int, float)) and version_number is not None:
            version_evals.setdefault(name, {}).setdefault(int(version_number), []).append(float(eval_score))

    latencies.sort()

    def _pct(p: float) -> int | None:
        if not latencies:
            return None
        return latencies[min(len(latencies) - 1, int(p * len(latencies)))]

    version_trend = [
        {
            "workflow": name,
            "versions": [
                {"version": v, "avg_eval": round(sum(scores) / len(scores), 2), "runs": len(scores)}
                for v, scores in sorted(buckets.items())
            ],
        }
        for name, buckets in version_evals.items()
        if len(buckets) > 0
    ]

    return {
        "runs_scanned": len(rows),
        "latency_p50_ms": _pct(0.50),
        "latency_p95_ms": _pct(0.95),
        "total_cost_usd": round(total_cost, 6) if total_cost is not None else None,
        "total_tokens": total_tokens,
        "top_workflows_by_cost": sorted(by_workflow.values(), key=lambda w: (w["cost_usd"] is not None, w["cost_usd"] or 0), reverse=True)[:8],
        "version_eval_trend": version_trend[:8],
    }


@router.get("/stream")
async def stream_observability(
    user_id: UUID = Depends(get_current_user_id),
):
    async def event_generator():
        async for event in stream_observability_events(str(user_id)):
            yield ": connected\n\n" if event is None else f"data: {json.dumps(event, default=str)}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream")