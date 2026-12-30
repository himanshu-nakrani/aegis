import type { BlockedCheckStep } from "@/lib/api";
import { nodeTypeLabel } from "@/lib/release-check";

function StepList({ steps }: { steps: BlockedCheckStep[] }) {
  return (
    <ul className="space-y-1.5">
      {steps.map((step) => (
        <li key={`${step.arm}:${step.node_id}`} className="break-words">
          <strong className="text-foreground">{step.label}</strong> ({nodeTypeLabel(step)}): {step.message}
        </li>
      ))}
    </ul>
  );
}

/** Names each step a check refuses to run, and what clears it. */
export function BlockedSteps({ steps, release }: { steps: BlockedCheckStep[]; release: boolean }) {
  const draft = steps.filter((step) => step.arm === "candidate");
  const base = steps.filter((step) => step.arm === "base");
  if (!steps.length) return null;
  return (
    <div role="alert" className="space-y-3 rounded border border-destructive/40 bg-destructive/10 p-3 text-xs text-muted">
      {!!draft.length && (
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-destructive">
            {release ? `These steps block a check of draft v${draft[0].version_number}` : "These steps block validation of the candidate"}
          </p>
          <StepList steps={draft} />
        </div>
      )}
      {!!base.length && (
        <div className="space-y-1.5">
          <p className="text-sm font-medium text-destructive">
            {release ? `These steps in published v${base[0].version_number} also block the check` : "These steps in the saved base also block validation"}
          </p>
          <StepList steps={base} />
          <p>
            {release
              ? "The draft is compared with the published version, so editing the draft doesn't clear these. If an earlier version doesn't have them, publish it from version history first."
              : "The candidate is compared with the saved base. To clear these, edit the workflow, save it, and open a new repair."}
          </p>
        </div>
      )}
    </div>
  );
}
