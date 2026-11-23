"""Server-facing contracts for immutable release evaluation artifacts."""
from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class EvaluatorDefinition(StrictModel):
    key: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z][A-Za-z0-9_.-]*$")
    eval_type: Literal["llm", "exact", "substring", "regex", "embedding", "json_schema", "numeric"]
    required: bool = True
    reference_required: bool | None = None
    builtin_preset: str | None = Field(default=None, max_length=128)
    preset_id: str | None = Field(default=None, max_length=128)
    provider: str | None = Field(default=None, max_length=32)
    model: str | None = Field(default=None, max_length=255)
    credential_id: UUID | None = None
    criteria: str | None = Field(default=None, max_length=12000)
    instruction: str | None = Field(default=None, max_length=16000)
    config: dict = Field(default_factory=dict, max_length=32)
    applicability: Literal["completed_outputs"] = "completed_outputs"
    evaluator_version: str | None = None


class EvaluatorConfig(StrictModel):
    evaluators: list[EvaluatorDefinition] = Field(min_length=1, max_length=16)
    aggregation_weights: dict[str, float] = Field(min_length=1, max_length=16)
    runtime_version: str = "release_evaluator_v1"
    evaluator_runtime_version: str | None = None

    @model_validator(mode="after")
    def validate_evaluators(self):
        keys = [row.key for row in self.evaluators]
        if len(keys) != len(set(keys)):
            raise ValueError("Evaluator keys must be unique")
        if set(self.aggregation_weights) != set(keys):
            raise ValueError("Aggregation weights must name exactly the configured evaluators")
        if any(weight <= 0 for weight in self.aggregation_weights.values()):
            raise ValueError("Aggregation weights must be positive")
        import math
        if any(not math.isfinite(weight) for weight in self.aggregation_weights.values()):
            raise ValueError("Aggregation weights must be finite")
        return self


class ReleaseThresholds(StrictModel):
    min_cases: int = Field(default=10, ge=1, le=500)
    min_comparable_cases: int = Field(default=1, ge=0, le=500)
    min_candidate_avg_score: float = Field(default=4.0, ge=1, le=5, allow_inf_nan=False)
    min_candidate_case_score: float = Field(default=3.0, ge=1, le=5, allow_inf_nan=False)
    max_eval_drop: float = Field(default=0.25, ge=0, le=4, allow_inf_nan=False)
    max_case_eval_drop: float = Field(default=1.0, ge=0, le=4, allow_inf_nan=False)
    max_candidate_failure_rate: Literal[0.0] = 0.0
    max_new_failure_cases: Literal[0] = 0
    recovery_mode: bool = False
    allow_unavailable_baseline: bool = False
    max_candidate_p95_latency_ms: int | None = Field(default=None, ge=0, le=86_400_000)
    max_p95_latency_increase_percent: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    max_candidate_mean_cost_usd: float | None = Field(default=None, ge=0, allow_inf_nan=False)
    max_cost_increase_percent: float | None = Field(default=None, ge=0, allow_inf_nan=False)

    @model_validator(mode="after")
    def validate_recovery(self):
        if self.min_comparable_cases == 0 and not self.recovery_mode:
            raise ValueError("min_comparable_cases=0 requires recovery_mode=true")
        if self.allow_unavailable_baseline and not (
            self.recovery_mode and self.min_comparable_cases == 0
        ):
            raise ValueError("allow_unavailable_baseline requires explicit zero-comparable recovery mode")
        return self


class ExecutionSafety(StrictModel):
    mode: Literal["read_only"] = "read_only"
    fixture_set_id: None = None


class EvaluationBudget(StrictModel):
    max_total_tokens: int = Field(default=200_000, ge=1, le=100_000_000)
    max_total_cost_usd: float | None = Field(default=5.0, gt=0, le=1_000_000, allow_inf_nan=False)
    timeout_seconds: int = Field(default=900, ge=30, le=3600)


class ReleasePolicyPut(StrictModel):
    expected_revision: int = Field(ge=0)
    dataset_id: UUID
    evaluator_config: EvaluatorConfig
    thresholds: ReleaseThresholds = Field(default_factory=ReleaseThresholds)
    execution_safety: ExecutionSafety = Field(default_factory=ExecutionSafety)
    budget: EvaluationBudget = Field(default_factory=EvaluationBudget)
    max_age_seconds: int = Field(default=86_400, ge=300, le=604_800)


class SupplementalCase(StrictModel):
    source_run_id: UUID | None = None
    input_text: str | None = Field(default=None, max_length=20_000)
    expected_output: str | None = None
    expected_output_source: Literal["human", "dataset"] = "human"
    assisted_draft: bool = False
    session_context: list = Field(default_factory=list, max_length=50)
    memory_context: dict = Field(default_factory=dict)
    tags: dict = Field(default_factory=dict)
    focal: bool = True


class EvaluationSnapshotCreate(StrictModel):
    dataset_id: UUID
    expected_dataset_revision: int = Field(ge=1)
    evaluator_config: EvaluatorConfig
    supplemental_cases: list[SupplementalCase] = Field(default_factory=list, max_length=500)


class ExecutionManifestCreate(StrictModel):
    version_id: UUID


class ReleaseCheckCreate(StrictModel):
    version_id: UUID
    expected_publication_generation: int = Field(ge=0)
    expected_policy_revision: int = Field(ge=1)


class PublicationRequest(StrictModel):
    version_id: UUID
    release_check_id: UUID
    expected_publication_generation: int = Field(ge=0)


class EvidenceExperimentCreate(StrictModel):
    """Internal repair/analysis evidence request; never grants publish authority."""
    workflow_id: UUID
    evaluation_snapshot_id: UUID
    candidate_manifest_id: UUID
    baseline_manifest_id: UUID | None = None
    validation_policy: ReleaseThresholds
    execution_safety: ExecutionSafety = Field(default_factory=ExecutionSafety)
    budget: EvaluationBudget = Field(default_factory=EvaluationBudget)

    @field_validator("workflow_id")
    @classmethod
    def required_workflow(cls, value):
        return value
