"""Request schema for the human-directed run-repair API."""

from __future__ import annotations

import math
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class StrictRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class OpenRepairRequest(StrictRequest):
    source_run_id: UUID
    base_version_id: UUID
    expected_draft_revision: int = Field(ge=0)


class ContextInclude(StrictRequest):
    input: bool = True
    final_output: bool = False
    terminal_status: bool = True
    failed_node_error: bool = True
    node_ids: list[str] = Field(default_factory=list, max_length=50)
    session_turn_ids: list[str] = Field(default_factory=list, max_length=50)
    retrieved_source_ids: list[str] = Field(default_factory=list, max_length=50)
    focal_expectation: bool = False


class Redaction(StrictRequest):
    evidence_id: str = Field(min_length=1, max_length=160)
    start: int = Field(ge=0)
    end: int = Field(ge=1)

    @model_validator(mode="after")
    def ordered(self):
        if self.end <= self.start:
            raise ValueError("redaction end must be greater than start")
        return self


class CreateContextRequest(StrictRequest):
    include: ContextInclude = Field(default_factory=ContextInclude)
    redactions: list[Redaction] = Field(default_factory=list, max_length=100)
    provider: str = Field(default="google", min_length=1, max_length=32)
    model: str = Field(min_length=1, max_length=255)
    focal_expectation: str | None = Field(default=None, max_length=16_000)


class DiagnosisConsent(StrictRequest):
    send_selected_context: bool
    max_total_tokens: int = Field(default=12_000, ge=1, le=100_000)
    timeout_seconds: int = Field(default=90, ge=1, le=300)


class DiagnoseRequest(StrictRequest):
    context_id: UUID
    context_hash: str = Field(min_length=8, max_length=72)
    instruction: str = Field(min_length=1, max_length=4_000)
    consent: DiagnosisConsent

    @field_validator("consent")
    @classmethod
    def explicit_consent(cls, value: DiagnosisConsent):
        if not value.send_selected_context:
            raise ValueError("explicit send_selected_context consent is required")
        return value


class ManualProposalRequest(StrictRequest):
    base_version_id: UUID
    base_graph_hash: str = Field(min_length=8, max_length=72)
    proposed_graph: dict[str, Any]
    source_proposal_id: UUID | None = None
    note: str = Field(default="", max_length=4_000)
    # Optional atomic registry-prompt detachment. The server resolves the
    # existing owned immutable template and never writes the prompt registry.
    detach_prompt_node_ids: list[str] = Field(default_factory=list, max_length=50)


class CreateCandidateRequest(StrictRequest):
    proposal_id: UUID
    reviewed_graph_hash: str = Field(min_length=8, max_length=72)
    expected_base_version_id: UUID
    expected_draft_revision: int = Field(ge=0)
    confirm_unpublished_candidate: bool


class SupplementalCase(StrictRequest):
    source_run_id: UUID | None = None
    input_text: str | None = Field(default=None, max_length=20_000)
    expected_output: str | None = Field(default=None, max_length=20_000)
    expected_output_source: Literal["human", "dataset"] = "human"
    assisted_draft: bool = False
    session_context: list[dict[str, Any]] = Field(default_factory=list, max_length=50)
    input_modified: bool = False


class EvaluationSnapshotRequest(StrictRequest):
    id: str | None = Field(default=None, max_length=128)
    content_hash: str | None = Field(default=None, max_length=72)
    dataset_id: UUID
    expected_dataset_revision: int = Field(ge=1)
    evaluator_config: dict[str, Any]
    supplemental_cases: list[SupplementalCase] = Field(default_factory=list, max_length=50)
    focal_case_id: str | None = Field(default=None, max_length=128)


class ValidationPolicy(StrictRequest):
    min_cases: int = Field(default=2, ge=1, le=500)
    min_comparable_cases: int = Field(default=1, ge=0, le=500)
    min_candidate_avg_score: float = Field(default=4.0, ge=1, le=5)
    min_candidate_case_score: float = Field(default=4.0, ge=1, le=5)
    max_eval_drop: float = Field(default=0.25, ge=0, le=4)
    max_case_eval_drop: float = Field(default=0.5, ge=0, le=4)
    max_candidate_failure_rate: Literal[0.0] = 0.0
    max_new_failure_cases: Literal[0] = 0
    recovery_mode: bool = False

    @model_validator(mode="after")
    def finite_and_recovery(self):
        for name in (
            "min_candidate_avg_score", "min_candidate_case_score",
            "max_eval_drop", "max_case_eval_drop", "max_candidate_failure_rate",
        ):
            if not math.isfinite(getattr(self, name)):
                raise ValueError(f"{name} must be finite")
        if self.min_comparable_cases == 0 and not self.recovery_mode:
            raise ValueError("zero comparable cases requires explicit recovery_mode")
        return self


class FocalPolicy(StrictRequest):
    focal_min_score: float = Field(default=4.0, ge=1, le=5)
    focal_min_improvement: float = Field(default=0.5, ge=0, le=4)

    @model_validator(mode="after")
    def finite(self):
        if not math.isfinite(self.focal_min_score) or not math.isfinite(self.focal_min_improvement):
            raise ValueError("focal thresholds must be finite")
        return self


class ExecutionSafety(StrictRequest):
    mode: Literal["read_only"] = "read_only"
    fixture_set_id: None = None


class ValidationBudget(StrictRequest):
    max_total_tokens: int = Field(default=100_000, ge=1, le=100_000_000)
    max_total_cost_usd: float | None = Field(default=5.0, gt=0, le=1_000_000)
    timeout_seconds: int = Field(default=900, ge=30, le=3600)

    @field_validator("max_total_cost_usd")
    @classmethod
    def finite_cost(cls, value: float | None):
        if value is not None and not math.isfinite(value):
            raise ValueError("max_total_cost_usd must be finite")
        return value


class ValidationExperiment(StrictRequest):
    workflow_id: UUID
    kind: Literal["regression"] = "regression"
    purpose: Literal["repair_validation"] = "repair_validation"
    evaluation_snapshot_id: str = Field(min_length=1, max_length=128)
    candidate_manifest_id: str = Field(min_length=1, max_length=128)
    baseline_manifest_id: str = Field(min_length=1, max_length=128)
    validation_policy: ValidationPolicy = Field(default_factory=ValidationPolicy)
    execution_safety: ExecutionSafety = Field(default_factory=ExecutionSafety)
    budget: ValidationBudget = Field(default_factory=ValidationBudget)


class CreateValidationRequest(StrictRequest):
    expected_draft_revision: int = Field(ge=0)
    experiment: ValidationExperiment
    focal_policy: FocalPolicy = Field(default_factory=FocalPolicy)
    snapshot: EvaluationSnapshotRequest | None = None
    # Execution consent is deliberately separate from diagnosis consent.
    execution_consent: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def snapshot_identity(self):
        if self.snapshot and self.snapshot.id and self.snapshot.id != self.experiment.evaluation_snapshot_id:
            raise ValueError("snapshot id does not match experiment evaluation_snapshot_id")
        return self


class CancelRepairRequest(StrictRequest):
    operation: Literal["diagnosis", "validation", "all"]


class RebaseRepairRequest(StrictRequest):
    base_version_id: UUID
    expected_draft_revision: int = Field(ge=0)


class AdoptRepairRequest(StrictRequest):
    candidate_version_id: UUID
    validation_id: UUID | None = None
    expected_draft_revision: int = Field(ge=0)
    mode: Literal["validated", "unvalidated"]
    acknowledge_no_publish: bool
    acknowledge_reasons_hash: str | None = Field(default=None, max_length=72)

    @model_validator(mode="after")
    def acknowledgements(self):
        if not self.acknowledge_no_publish:
            raise ValueError("acknowledge_no_publish is required")
        if self.mode == "validated" and self.validation_id is None:
            raise ValueError("validated adoption requires validation_id")
        if self.mode == "unvalidated" and not self.acknowledge_reasons_hash:
            raise ValueError("unvalidated adoption requires current acknowledge_reasons_hash")
        return self
