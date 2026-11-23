"""Durable table persistence through real workflow execution."""
import json
import uuid

import pytest

from app.auth.deps import DEFAULT_DEV_USER_ID
from app.db import models
from app.db.database import SessionLocal
from app.services import executor
from app.services.data_table_nodes import table_node_config_error
from app.services.data_table_service import create_table, get_row, list_rows
from tests.conftest import valid_graph

@pytest.mark.asyncio
async def test_table_upsert_lookup_persist_through_real_workflow_execution(monkeypatch):
    async def no_drain():
        return None

    monkeypatch.setattr(executor, "_drain_queued_runs", no_drain)
    db = SessionLocal()
    workflow = models.Workflow(user_id=DEFAULT_DEV_USER_ID, name="Durable tables")
    db.add(workflow)
    db.flush()
    table = create_table(db, workflow_id=workflow.id, user_id=DEFAULT_DEV_USER_ID, name="State", description="Durable execution state")
    graph = valid_graph([
        {"id": "save", "data": {"nodeType": "table_upsert", "label": "Save", "tableId": str(table.id), "tableKey": "{{input.key}}", "tableFields": {"value": "{{input.value}}"}}},
        {"id": "read", "data": {"nodeType": "table_lookup", "label": "Read", "tableId": str(table.id), "tableKey": "{{input.key}}"}},
    ], [{"id": "save-read", "source": "save", "target": "read"}])
    version = models.WorkflowVersion(workflow_id=workflow.id, version_number=1, graph_json=graph)
    workflow.draft_version = version
    workflow.latest_version = version
    workflow.draft_revision = 1
    db.add(version)
    db.flush()

    for value in ("persisted", "updated"):
        run = models.WorkflowRun(workflow_version_id=version.id, status="pending", input_text=json.dumps({"key": "first", "value": value}))
        db.add(run)
        db.commit()
        run_id = run.id
        await executor.execute_run(run_id)
        db.expire_all()
        assert get_row(db, table.id, "first").data_json == {"value": value}
        completed = db.get(models.WorkflowRun, run_id)
        assert completed.status == "completed", completed.final_output
        assert f'"value": "{value}"' in completed.final_output
    assert list_rows(db, table, filters={"value": "updated"}, limit=25, offset=0)[1] == 1
    db.close()


def test_table_configuration_requires_key_and_reference():
    assert table_node_config_error({"nodeType": "table_upsert", "tableId": ""}) is not None
    assert table_node_config_error({"nodeType": "table_lookup", "tableId": str(uuid.uuid4())}) is not None
