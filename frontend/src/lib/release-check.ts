import type { BlockedCheckStep, RepairValidation } from "@/lib/api";

/** Deep link to the check-and-publish section of an adopted repair. */
export const RELEASE_CHECK_ANCHOR = "release-check";
export const repairHref = (workflowId: string, repairId: string, section?: string) =>
  `/workflows/${workflowId}/repairs/${repairId}${section ? `#${section}` : ""}`;

/** Why a check stopped, with the next step the user can take. */
const CHECK_REASONS: Record<string, string> = {
  unsafe_graph: "The check refused to run because some steps aren't safe to run in a check.",
  fixture_mismatch: "A step made a different request than the one recorded.",
  fixture_changed: "The recorded responses changed after the check was created. Run a new check.",
  token_budget_exceeded: "The check reached its model token limit. Use a dataset with fewer or shorter cases.",
  timeout: "The check ran out of time. Use a smaller dataset, then check again.",
  expected_output_missing: "Every case needs an expected output. Add the missing ones to the dataset, then check again.",
  regression_coverage_missing:
    "The dataset doesn't cover enough. Use at least 2 cases, and make sure the version being compared completes each one.",
  regression_detected: "At least one case got worse.",
  target_not_met: "At least one case didn't match its expected output.",
  execution_deferred: "A case finished without reaching the end of the workflow.",
  execution_failed: "A step failed while running a case.",
  uncertain_execution: "The check was interrupted partway through a case. Run a new check.",
  worker_failure: "The check stopped unexpectedly. Run a new check.",
  source_revoked: "The check used knowledge that is no longer available.",
  evidence_erased: "The evidence for this check was erased.",
};

/** Why a finished check can't authorize publishing the current draft. */
const RELEASE_PROBLEMS: Record<string, string> = {
  check_missing: "No release check covers this version yet.",
  draft_changed: "The draft changed after this check. Run a new check for the current draft.",
  check_not_passed: "This check didn't pass.",
  check_expired: "This check is more than a day old. Run a new one.",
  published_version_changed: "The published version changed after this check. Run a new one.",
  dependencies_changed: "A prompt, credential or knowledge source changed after this check. Run a new one.",
  dataset_changed: "The dataset changed after this check. Run a new one.",
};

const readable = (code: string) => `${code.replaceAll("_", " ")}.`;

/** A release check compares published with draft; a repair compares its saved base with the candidate. */
export const armLabel = (arm: "base" | "candidate", release: boolean) =>
  arm === "base" ? (release ? "published version" : "saved base") : release ? "draft" : "candidate";

export const checkReason = (reason?: string) => (reason ? CHECK_REASONS[reason] ?? readable(reason) : null);
export const releaseProblem = (problem: string) => RELEASE_PROBLEMS[problem] ?? readable(problem);

export function mismatchDetail(summary: RepairValidation["summary"], stepLabel: (nodeId: string) => string) {
  const mismatch = summary.fixture_mismatch;
  if (!mismatch) return null;
  const where = `case ${mismatch.case_ordinal}, ${armLabel(mismatch.arm, summary.purpose === "release_check")}`;
  return mismatch.node_id
    ? `${stepLabel(mismatch.node_id)} in ${where}. Refresh the requests, answer them, then check again.`
    : `Fewer requests than recorded in ${where}. Refresh the requests, then check again.`;
}

export const nodeTypeLabel = (step: Pick<BlockedCheckStep, "node_type">) => step.node_type.replaceAll("_", " ");
