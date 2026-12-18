"use client";

import { useId, useMemo, useRef, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell, Plus } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { LoadingState } from "@/components/ui/loading-state";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InlineQueryError } from "@/components/ui/inline-error";
import { SettingsSection } from "@/components/settings/SettingsSection";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RowDeleteButton } from "@/components/ui/row-delete-button";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { api } from "@/lib/api";
import { formatFullTimestamp, formatRelativeTime } from "@/lib/format-date";
import { queryKeys } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import type { OpsConfig } from "@/types/workflow";

const METRICS = [
  { value: "failure_rate", label: "Failure rate", hint: "0–1 over window" },
  { value: "eval_avg", label: "Avg eval score", hint: "1–5, use < operator" },
  { value: "guardrail_blocks", label: "Guardrail blocks", hint: "count over window" },
  { value: "cost_usd", label: "Cost (USD)", hint: "sum over window" },
  { value: "latency_p95", label: "Latency p95 (ms)", hint: "95th pct over window" },
  { value: "latency_p99", label: "Latency p99 (ms)", hint: "99th pct over window" },
];
const WINDOW_RANGE = [5, 1440] as const;
const BASELINE_WINDOW_RANGE = [10, 10080] as const;

function parseWindowMinutes(input: string, [min, max]: readonly [number, number]) {
  const minutes = Number(input);
  return Number.isInteger(minutes) && minutes >= min && minutes <= max ? minutes : null;
}

/** Alert rules: evaluated every scheduler tick; breaches fire the webhook. */
export function AlertsCard() {
  const queryClient = useQueryClient();
  const baseId = useId();
  const fieldId = (name: string) => `${baseId}-${name}`;
  const [metric, setMetric] = useState("failure_rate");
  const [operator, setOperator] = useState<"gt" | "lt">("gt");
  const [threshold, setThreshold] = useState("0.5");
  const [windowMinutes, setWindowMinutes] = useState("60");
  const [comparison, setComparison] = useState<"absolute" | "baseline">("absolute");
  const [baselineWindow, setBaselineWindow] = useState("360");
  const [channelUrl, setChannelUrl] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const pendingToggles = useRef(new Set<string>());
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(new Set());

  const rulesQuery = useQuery({ queryKey: queryKeys.alertRules, queryFn: api.listAlertRules });
  const { data: rules = [] } = rulesQuery;
  const rulesError = rulesQuery.isError || (rulesQuery.isPending && rulesQuery.isFetched);
  const rulesRetryState = rulesQuery.isFetching
    ? "retrying"
    : rulesQuery.isError && rulesQuery.errorUpdateCount > 1
      ? "failed"
      : "idle";
  const hasScopedRules = rules.some((rule) => rule.workflow_id !== null);
  const workflowsQuery = useQuery({
    queryKey: queryKeys.workflows,
    queryFn: api.listWorkflows,
    enabled: hasScopedRules,
  });
  const workflows = workflowsQuery.data ?? [];
  const workflowNamesError = hasScopedRules &&
    (workflowsQuery.isError || (workflowsQuery.isPending && workflowsQuery.isFetched));
  const workflowNamesRetryState = workflowsQuery.isFetching
    ? "retrying"
    : workflowsQuery.isError && workflowsQuery.errorUpdateCount > 1
      ? "failed"
      : "idle";
  const ALERT_PAGE = 50;
  const eventsQuery = useInfiniteQuery({
    queryKey: [...queryKeys.alertEvents, "paged"],
    queryFn: ({ pageParam }) => api.listAlertEvents(ALERT_PAGE, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.length < ALERT_PAGE
        ? undefined
        : allPages.reduce((count, page) => count + page.length, 0),
    refetchInterval: 60_000,
  });
  const events = eventsQuery.data?.pages.flat() ?? [];
  const eventsError = eventsQuery.isError;
  const refetchEvents = eventsQuery.refetch;

  const refresh = () => {
    const rulesRefetch = queryClient.invalidateQueries({ queryKey: queryKeys.alertRules });
    void queryClient.invalidateQueries({ queryKey: queryKeys.alertEvents });
    return rulesRefetch;
  };

  const trimmedThreshold = threshold.trim();
  const thresholdValue = trimmedThreshold === "" ? NaN : Number(trimmedThreshold);
  const thresholdIsValid = Number.isFinite(thresholdValue);
  const windowValue = parseWindowMinutes(windowMinutes, WINDOW_RANGE);
  const baselineValue = parseWindowMinutes(baselineWindow, BASELINE_WINDOW_RANGE);
  const baselineIsInvalid = comparison === "baseline" && baselineValue === null;

  // An identical rule would page twice for one breach — block the duplicate at
  // the form instead of letting the list fill with twins.
  const draftIsDuplicate = useMemo(
    () =>
      rules.some(
        (rule) =>
          rule.workflow_id === null &&
          rule.metric === metric &&
          rule.operator === operator &&
          rule.threshold === thresholdValue &&
          rule.window_minutes === windowValue &&
          rule.comparison === comparison &&
          (rule.baseline_window_minutes ?? null) ===
            (comparison === "baseline" ? baselineValue : null)
      ),
    [rules, metric, operator, thresholdValue, windowValue, comparison, baselineValue]
  );
  const canCreateRule = rulesQuery.isSuccess && !draftIsDuplicate;

  const create = async () => {
    if (saving || !canCreateRule) return;
    if (!thresholdIsValid) {
      toast.error("Threshold must be a number");
      return;
    }
    if (windowValue === null || baselineIsInvalid) return;
    setSaving(true);
    try {
      await api.createAlertRule({
        workflow_id: null,
        metric,
        operator,
        threshold: thresholdValue,
        window_minutes: windowValue,
        comparison,
        baseline_window_minutes: comparison === "baseline" ? baselineValue : null,
        channel_url: channelUrl.trim() || null,
        enabled: true,
      });
      void refresh();
      toast.success("Alert rule created");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to create rule");
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsSection
      id="settings-alerts"
      title="Alerts"
      description="Monitor failures, evaluation scores, cost, latency, and guardrail blocks."
    >
      <details className="rounded-md border border-border">
        <summary className="focus-ring flex cursor-pointer list-none items-center justify-between gap-3 rounded-md px-3 py-2.5 text-sm font-medium text-foreground transition-colors hover:bg-surface-hover [&::-webkit-details-marker]:hidden">
          <span className="flex items-center gap-2">
            <Plus className="h-3.5 w-3.5 text-muted" aria-hidden />
            Create alert rule
          </span>
          <span className="hidden text-xs font-normal text-muted sm:inline">
            Set a metric threshold and window
          </span>
        </summary>
        <form
          className="space-y-3 border-t border-border p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
      <div className="grid gap-2 sm:grid-cols-5">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={fieldId("metric")}>Metric</Label>
            <Select value={metric} onValueChange={setMetric}>
              <SelectTrigger
                id={fieldId("metric")}
                className="w-full"
                aria-label="Alert metric"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {METRICS.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={fieldId("operator")}>Operator</Label>
            <Select value={operator} onValueChange={(v) => setOperator(v as "gt" | "lt")}>
              <SelectTrigger
                id={fieldId("operator")}
                className="w-full"
                aria-label="Comparison operator"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="gt">&gt;</SelectItem>
                <SelectItem value="lt">&lt;</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={fieldId("threshold")}>Threshold</Label>
            <Input
              id={fieldId("threshold")}
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              placeholder="0.5"
              aria-label="Threshold"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={fieldId("window")}>Window (min)</Label>
            <Input
              id={fieldId("window")}
              value={windowMinutes}
              onChange={(e) => setWindowMinutes(e.target.value)}
              placeholder="60"
              aria-label="Window minutes"
              aria-invalid={windowValue === null}
              aria-describedby={windowValue === null ? fieldId("window-error") : undefined}
              className="aria-[invalid=true]:border-destructive"
            />
            {windowValue === null && (
              <p id={fieldId("window-error")} role="alert" className="text-xs text-destructive">
                Enter a whole number from {WINDOW_RANGE[0]} to {WINDOW_RANGE[1]}.
              </p>
            )}
          </div>
        </div>
        <details className="peer rounded-md border border-border bg-surface-input px-3 py-2">
          <summary className="focus-ring cursor-pointer text-xs font-medium text-foreground">
            Advanced options
          </summary>
          <div className="mt-3 space-y-3 border-t border-border pt-3">
        <div className="grid gap-2 sm:grid-cols-5">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={fieldId("comparison")}>Comparison</Label>
            <Select
              value={comparison}
              onValueChange={(v) => setComparison(v as "absolute" | "baseline")}
            >
              <SelectTrigger
                id={fieldId("comparison")}
                className="w-full"
                aria-label="Comparison mode"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="absolute">Absolute threshold</SelectItem>
                <SelectItem value="baseline">Anomaly (vs baseline ×)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {comparison === "baseline" && (
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={fieldId("baseline-window")}>Baseline window (min)</Label>
              <Input
                id={fieldId("baseline-window")}
                value={baselineWindow}
                onChange={(e) => setBaselineWindow(e.target.value)}
                placeholder="360"
                aria-label="Baseline window minutes"
                aria-invalid={baselineIsInvalid}
                aria-describedby={baselineIsInvalid ? fieldId("baseline-window-error") : undefined}
                className="aria-[invalid=true]:border-destructive"
              />
              {baselineIsInvalid && (
                <p id={fieldId("baseline-window-error")} role="alert" className="text-xs text-destructive">
                  Enter a whole number from {BASELINE_WINDOW_RANGE[0]} to {BASELINE_WINDOW_RANGE[1]}.
                </p>
              )}
            </div>
          )}
          {/* Full width so the longer baseline copy isn't squeezed into a 1/5 column. */}
          <p className="form-hint sm:col-span-5">
            {comparison === "baseline"
              ? "Threshold is a ratio — e.g. 2 means 2× the baseline window."
              : "Threshold is a raw value in the metric's own units."}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={fieldId("webhook")}>Webhook URL (optional)</Label>
          <Input
            id={fieldId("webhook")}
            value={channelUrl}
            onChange={(e) => setChannelUrl(e.target.value)}
            placeholder="Slack incoming webhook URL"
            autoComplete="off"
          />
        </div>
          </div>
        </details>
        {baselineIsInvalid && (
          <p role="alert" className="text-xs text-destructive peer-open:hidden">
            Check the baseline window in Advanced options.
          </p>
        )}
        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={saving || !canCreateRule || !thresholdIsValid || windowValue === null || baselineIsInvalid}
            title={
              draftIsDuplicate
                ? "An identical rule already exists in the list below"
                : undefined
            }
            className="w-full sm:w-auto"
          >
            <Plus className="h-4 w-4" aria-hidden />
            {saving ? "Saving…" : "Add rule"}
          </Button>
        </div>
        </form>
      </details>

        <div className="space-y-1.5">
          {workflowNamesError && (
            <InlineQueryError
              message="Couldn't load workflow names"
              onRetry={() => void workflowsQuery.refetch({ cancelRefetch: false })}
              retryState={workflowNamesRetryState}
            />
          )}
          {rules.map((rule) => {
            const isBaseline = rule.comparison === "baseline";
            const operator = rule.operator === "gt" ? ">" : "<";
            const threshold = `${rule.threshold}${isBaseline ? "× baseline" : ""}`;
            const baseline = isBaseline && rule.baseline_window_minutes
              ? ` / ${rule.baseline_window_minutes}m`
              : "";
            const condition = `${rule.metric} ${operator} ${threshold} · ${rule.window_minutes}m${baseline}`;
            const workflowId = rule.workflow_id;
            const workflowName = workflows.find((workflow) => workflow.id === workflowId)?.name.trim();
            const hasSharedName = workflowName && workflows.some(
              (workflow) => workflow.id !== workflowId && workflow.name.trim() === workflowName
            );
            const scope = hasSharedName ? `${workflowName} (${workflowId})` : workflowName || workflowId;
            const controlName = scope ? `${condition} · workflow ${scope}` : condition;

            return (
              <div
                key={rule.id}
                className="group flex flex-col gap-2 rounded-md border border-border bg-surface-input px-3 py-2 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 space-y-0.5">
                  <p
                    className={cn(
                      "break-words font-mono text-xs text-foreground",
                      !rule.enabled && "text-muted line-through"
                    )}
                  >
                    {condition}
                    {rule.channel_url ? " · webhook" : ""}
                  </p>
                  <p className="break-words text-2xs text-muted">{scope || "All workflows"}</p>
                </div>
                <div className="flex w-full items-center justify-end gap-2 sm:w-auto">
                  {rule.last_fired_at && (
                    <Badge variant="warning" title={formatFullTimestamp(rule.last_fired_at)}>
                      fired{" "}
                      <span className="font-mono tabular-nums">
                        {formatRelativeTime(rule.last_fired_at)}
                      </span>
                    </Badge>
                  )}
                  <Switch
                    size="sm"
                    checked={rule.enabled}
                    aria-disabled={togglingIds.has(rule.id) || undefined}
                    aria-label={controlName}
                    className="aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                    onCheckedChange={async (next) => {
                      if (pendingToggles.current.has(rule.id)) return;
                      pendingToggles.current.add(rule.id);
                      setTogglingIds(new Set(pendingToggles.current));
                      try {
                        await api.updateAlertRule(rule.id, { enabled: next });
                        await refresh();
                      } catch (error) {
                        toast.error(
                          error instanceof Error ? error.message : "Failed to update rule"
                        );
                      } finally {
                        pendingToggles.current.delete(rule.id);
                        setTogglingIds(new Set(pendingToggles.current));
                      }
                    }}
                  />
                  <RowDeleteButton
                    aria-label={`Delete rule ${controlName}`}
                    disabled={deletingId === rule.id}
                    onClick={async () => {
                      setDeletingId(rule.id);
                      try {
                        await api.deleteAlertRule(rule.id);
                        void refresh();
                        toast.success("Rule deleted");
                      } catch (error) {
                        toast.error(error instanceof Error ? error.message : "Failed to delete rule");
                      } finally {
                        setDeletingId(null);
                      }
                    }}
                  />
                </div>
              </div>
            );
          })}
          {rulesError ? (
            <InlineQueryError
              message="Couldn't load alert rules"
              onRetry={() => void rulesQuery.refetch({ cancelRefetch: false })}
              retryState={rulesRetryState}
            />
          ) : rulesQuery.isPending ? (
            <LoadingState variant="list" label="Loading alert rules…" />
          ) : rules.length === 0 ? (
            <EmptyState
              compact
              icon={Bell}
              title="No alert rules yet"
              description="Add a rule above — breaches are logged and sent to your webhook."
            />
          ) : null}
        </div>

        {(eventsError || events.length > 0) && (
          <div className="space-y-1 border-t border-border pt-3">
            <p className="text-micro">Recent alert events</p>
            {eventsError ? (
              <InlineQueryError
                message="Couldn't load recent alert events"
                onRetry={() => void refetchEvents()}
              />
            ) : (
              <>
                {events.map((event) => (
                  <p key={event.id} className="break-words font-mono text-xs text-warning">
                    <span className="tabular-nums">
                      {event.fired_at ? formatFullTimestamp(event.fired_at) : "—"}
                    </span>{" "}
                    — {event.message}
                  </p>
                ))}
                {eventsQuery.hasNextPage && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void eventsQuery.fetchNextPage()}
                    disabled={eventsQuery.isFetchingNextPage}
                  >
                    {eventsQuery.isFetchingNextPage ? "Loading…" : "Load more events"}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
    </SettingsSection>
  );
}

const OPS_LABELS: Partial<Record<keyof OpsConfig, string>> = {
  retention_enabled: "Run retention purge",
  run_retention_days: "Retention window (days)",
  otel_enabled: "OpenTelemetry export",
  otel_sample_rate: "OTel sample rate",
  schedule_poll_seconds: "Scheduler poll (s)",
  max_concurrent_runs: "Max concurrent runs",
};

/** Sampling is persisted instance-wide; the remaining knobs are env-driven. */
export function OpsConfigCard() {
  const queryClient = useQueryClient();
  const sampleRateId = useId();
  const [percentageDraft, setPercentageDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const configQuery = useQuery({
    queryKey: queryKeys.opsConfig,
    queryFn: api.getOpsConfig,
  });
  const { data } = configQuery;
  const retryConfig = useMutation({
    mutationFn: () => configQuery.refetch({ cancelRefetch: false, throwOnError: true }),
  });
  const retryState = configQuery.isFetching
    ? "retrying"
    : configQuery.isError && retryConfig.error === configQuery.error
      ? "failed"
      : "idle";
  const percentage = percentageDraft ?? String(Number(((data?.online_eval_sample_rate ?? 0) * 100).toFixed(8)));
  const parsedPercentage = Number(percentage);
  const validPercentage = percentage.trim() !== "" && Number.isFinite(parsedPercentage) && parsedPercentage >= 0 && parsedPercentage <= 100;
  const showPercentageError = percentageDraft !== null && !validPercentage;

  async function saveSamplingRate() {
    if (!validPercentage) return;
    setSaving(true);
    try {
      const updated = await api.updateOnlineEvalSampleRate(parsedPercentage / 100);
      queryClient.setQueryData(queryKeys.opsConfig, updated);
      setPercentageDraft(null);
      toast.success("Online evaluation sampling saved");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save sampling rate");
    } finally {
      setSaving(false);
    }
  }
  return (
    <SettingsSection
      id="settings-ops"
      title="Operational config"
      description="Tune online evaluation sampling and inspect environment settings."
    >
      {configQuery.isPending && !configQuery.isFetched ? (
        <LoadingState variant="list" label="Loading operational config…" />
      ) : configQuery.isError || !data ? (
        <InlineQueryError
          message="Couldn't load operational config"
          onRetry={() => retryConfig.mutate()}
          retryState={retryState}
        />
      ) : (
        <div className="space-y-4">
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void saveSamplingRate();
            }}
          >
            <Label htmlFor={sampleRateId}>Online evaluation sample rate (%)</Label>
            <div className="flex items-center gap-2">
              <Input
                id={sampleRateId}
                type="number"
                min={0}
                max={100}
                step="any"
                value={percentage}
                onChange={(event) => setPercentageDraft(event.target.value)}
                disabled={saving}
                aria-invalid={showPercentageError || undefined}
                aria-describedby={showPercentageError
                  ? `${sampleRateId}-error ${sampleRateId}-help`
                  : `${sampleRateId}-help`}
                className="w-28 font-mono aria-[invalid=true]:border-destructive"
              />
              <Button
                type="submit"
                variant="outline"
                disabled={saving || !validPercentage || parsedPercentage === Number((data.online_eval_sample_rate * 100).toFixed(8))}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
            {showPercentageError && (
              <p id={`${sampleRateId}-error`} role="alert" className="text-xs text-destructive">
                Enter a percentage from 0 to 100
              </p>
            )}
            <p id={`${sampleRateId}-help`} className="max-w-xl text-xs text-muted">
              Sampled runs add a judge-model call and token cost. 0% disables sampling; 100% scores
              every eligible run. Changes apply without a restart.
            </p>
          </form>
          <details className="border-t border-border pt-3">
            <summary className="focus-ring cursor-pointer text-xs font-medium text-muted">
              Environment-driven settings
            </summary>
            <div className="mt-3 space-y-1.5 border-t border-border pt-3">
            {(Object.keys(OPS_LABELS) as Array<keyof OpsConfig>).map((key) => (
              <div key={key} className="flex items-center justify-between font-mono text-xs">
                <span className="text-muted">{OPS_LABELS[key]}</span>
                <span className="text-foreground">
                  {typeof data[key] === "boolean"
                    ? data[key] ? "enabled" : "disabled"
                    : String(data[key] ?? "—")}
                </span>
              </div>
            ))}
            </div>
            <p className="mt-3 text-xs text-muted">Change these knobs in backend/.env and restart.</p>
          </details>
        </div>
      )}
    </SettingsSection>
  );
}
