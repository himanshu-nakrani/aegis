"use client";

import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api, type FixtureCall, type FixtureRecord, type FixtureRequestOptions, type RecordedStep } from "@/lib/api";
import { armLabel, checkReason } from "@/lib/release-check";

type Answer = Record<string, string>;

const selectClass = "h-8 rounded-md border border-border bg-surface-input px-2 text-xs text-foreground";
// The request is part of the key: when it changes, its old answer no longer applies.
const callKey = (call: FixtureCall) =>
  JSON.stringify([call.arm, call.case_ordinal, call.ordinal, call.node_id, call.tool, call.request]);

const parseStatus = (value?: string) => (/^[1-5]\d\d$/.test(value ?? "") ? Number(value) : null);

function parseRows(value?: string): Record<string, unknown>[] | null {
  try {
    const rows: unknown = JSON.parse(value ?? "");
    return Array.isArray(rows) && rows.every((row) => row && typeof row === "object" && !Array.isArray(row)) ? rows : null;
  } catch {
    return null;
  }
}

/** The typed response for one call, or null until the user has fully answered it. */
function parseAnswer(tool: FixtureCall["tool"], answer: Answer = {}): Record<string, unknown> | null {
  if (tool === "slack" || tool === "discord") {
    const status = parseStatus(answer.status);
    return status === null ? null : { response_status: status };
  }
  if (tool === "http") {
    const status = parseStatus(answer.status);
    return status === null ? null : { response_status: status, response_body: answer.body ?? "" };
  }
  if (tool === "email") {
    if (answer.delivery === "queued") return { delivery: "queued" };
    const recipient = answer.recipient?.trim();
    return answer.delivery === "sent" && recipient ? { delivery: "sent", recipient_alias: recipient } : null;
  }
  if (tool === "human_approval") return answer.approved ? { approved: answer.approved === "yes" } : null;
  const rows = parseRows(answer.rows);
  return rows && { rows };
}

function toRecord(call: FixtureCall, answer?: Answer): FixtureRecord | null {
  const response = parseAnswer(call.tool, answer);
  if (!response) return null;
  const { case_ordinal, input_hash, ordinal, node_id, arm, tool, schema_version, request } = call;
  return { case_ordinal, input_hash, ordinal, node_id, arm, tool, schema_version, ...request, ...response };
}

function AnswerFields({ tool, answer, name, onChange }: {
  tool: FixtureCall["tool"];
  answer: Answer;
  name: string;
  onChange: (next: Answer) => void;
}) {
  const set = (field: string) => (event: { target: { value: string } }) => onChange({ ...answer, [field]: event.target.value });
  const status = (
    <label className="block">Response status
      <Input size="sm" className="mt-1 max-w-32" inputMode="numeric" placeholder="200" aria-label={`Response status for ${name}`}
        aria-invalid={Boolean(answer.status) && parseStatus(answer.status) === null}
        value={answer.status ?? ""} onChange={set("status")} />
    </label>
  );
  if (tool === "slack" || tool === "discord") return status;
  if (tool === "http") return (
    <div className="space-y-2">
      {status}
      <label className="block">Response body
        <Textarea className="mt-1 text-xs" aria-label={`Response body for ${name}`} value={answer.body ?? ""} onChange={set("body")} />
      </label>
    </div>
  );
  if (tool === "postgres") {
    const invalid = Boolean(answer.rows) && parseRows(answer.rows) === null;
    return (
      <label className="block">Rows returned, as a JSON array of objects
        <Textarea className="mt-1 font-mono text-xs" placeholder='[{"id": 1}]' aria-label={`Rows for ${name}`}
          aria-invalid={invalid} value={answer.rows ?? ""} onChange={set("rows")} />
        {invalid && <span className="text-destructive">Enter a JSON array of objects, or [] for no rows.</span>}
      </label>
    );
  }
  const [field, label, choices] = tool === "email"
    ? ["delivery", "Delivery result", [["sent", "Sent"], ["queued", "Queued"]]] as const
    : ["approved", "Decision", [["yes", "Approved"], ["no", "Denied"]]] as const;
  return (
    <div className="space-y-2">
      <label className="block">{label}{" "}
        <select className={selectClass} aria-label={`${label} for ${name}`} value={answer[field] ?? ""} onChange={set(field)}>
          <option value="">Choose…</option>
          {choices.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
      </label>
      {tool === "email" && answer.delivery === "sent" && (
        <label className="block">Recipient, as the step reports it
          <Input size="sm" className="mt-1 max-w-72" placeholder="ops@example.com" aria-label={`Recipient for ${name}`}
            value={answer.recipient ?? ""} onChange={set("recipient")} />
        </label>
      )}
    </div>
  );
}

/**
 * Lists the requests a check would make and collects the user's answers. The
 * check replays them, so nothing here or in the check reaches a live service.
 * Remount (via `key`) when the cases change: answers belong to specific cases.
 */
export function RecordedResponses({ repairId, options, steps, maxTokens, disabled, onChange }: {
  repairId: string;
  options: FixtureRequestOptions | null;
  steps: RecordedStep[];
  /** Zero when no step calls a model. */
  maxTokens: number;
  disabled?: boolean;
  /** Receives every record once all requests are answered (none, if no case makes one), otherwise null. */
  onChange: (records: FixtureRecord[] | null) => void;
}) {
  const [calls, setCalls] = useState<FixtureCall[] | null>(null);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const labels = useMemo(() => new Map(steps.map((step) => [step.node_id, step.label])), [steps]);

  const report = (nextCalls: FixtureCall[], nextAnswers: Record<string, Answer>, stopped: string | null) => {
    const records = nextCalls.map((call) => toRecord(call, nextAnswers[callKey(call)]));
    onChange(!stopped && records.every((record) => record !== null) ? (records as FixtureRecord[]) : null);
  };
  const capture = useMutation({
    mutationFn: (request: FixtureRequestOptions) => api.captureFixtureRequests(repairId, {
      ...request,
      records: (calls ?? []).map((call) => toRecord(call, answers[callKey(call)])).filter((record) => record !== null),
    }),
    onSuccess: (result) => {
      setCalls(result.calls);
      report(result.calls, answers, result.stopped);
    },
  });

  // Both versions usually send the same request; ask once and record it for each.
  const groups = useMemo(() => {
    const byRequest = new Map<string, FixtureCall[]>();
    for (const call of calls ?? []) {
      const key = JSON.stringify([call.case_ordinal, call.ordinal, call.node_id, call.request]);
      byRequest.set(key, [...(byRequest.get(key) ?? []), call]);
    }
    return Array.from(byRequest.entries());
  }, [calls]);
  const answerFor = (group: FixtureCall[]) => answers[callKey(group[0])] ?? {};
  const update = (targets: FixtureCall[], answer: Answer) => {
    const next = { ...answers };
    for (const call of targets) next[callKey(call)] = answer;
    setAnswers(next);
    report(calls ?? [], next, capture.data?.stopped ?? null);
  };
  const answered = groups.filter(([, group]) => group.every((call) => parseAnswer(call.tool, answers[callKey(call)]))).length;
  const result = capture.data;
  const release = options?.purpose === "release_check";
  const comparesTwo = new Set((calls ?? []).map((call) => call.arm)).size > 1;

  return (
    <div className="space-y-3 rounded border border-border p-3 text-xs">
      <div className="space-y-1">
        <p className="text-sm font-medium text-foreground">Recorded responses</p>
        <p className="text-muted">
          {steps.map((step) => step.label).join(", ")} {steps.length === 1 ? "reaches" : "reach"} an outside service or person.
          A check never contacts them. It replays the responses you supply here.
        </p>
        {maxTokens > 0 && (
          <p className="text-muted">Finding the requests runs the model steps, using up to {maxTokens.toLocaleString()} tokens in addition to the check.</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={disabled || !options || capture.isPending}
          onClick={() => options && capture.mutate(options)}>
          {capture.isPending ? "Finding requests…" : calls ? "Refresh requests" : "Find requests to answer"}
        </Button>
        {!!groups.length && <span role="status" className="text-muted">{answered} of {groups.length} answered</span>}
        {!options && <span className="text-muted">Select a dataset first.</span>}
      </div>
      {capture.error && <p role="alert" className="text-destructive">Couldn&apos;t find the requests: {checkReason(capture.error.message)}</p>}
      {result?.stopped && <p role="alert" className="text-destructive">This list is incomplete. {checkReason(result.stopped)}</p>}
      {result && !result.calls.length && !result.stopped && (
        <p className="text-muted">No case reaches these steps, so the check needs no responses. Add a case that does if you want them covered.</p>
      )}
      {!!result?.unfinished.length && (
        <p className="text-muted">
          {result.unfinished.length === 1 ? "One run" : `${result.unfinished.length} runs`} stopped early, which can happen before
          responses are filled in. Answer the requests below, then refresh to find any later ones.
        </p>
      )}
      {groups.map(([key, group]) => {
        const call = group[0];
        const label = labels.get(call.node_id) ?? call.node_id;
        const name = `${label}, case ${call.case_ordinal}${group.length === 1 && call.arm === "base" ? `, ${armLabel("base", release)}` : ""}`;
        const siblings = groups.filter(([, other]) => other[0].node_id === call.node_id).flatMap(([, other]) => other);
        return (
          <fieldset key={key} disabled={disabled} className="min-w-0 space-y-2 rounded border border-border p-3">
            <legend className="px-1 font-medium text-foreground">
              {label} · case {call.case_ordinal}
              {comparesTwo && ` · ${group.length > 1 ? "both versions" : armLabel(call.arm, release)}`}
            </legend>
            <p className="break-words text-muted">Input: {JSON.stringify(call.input)}</p>
            <div>
              <p className="text-muted">Request</p>
              <dl className="mt-1 space-y-1 rounded bg-surface-input p-2">
                {Object.entries(call.request).filter(([, value]) => value !== null && JSON.stringify(value) !== "{}").map(([field, value]) => (
                  <div key={field} className="flex gap-2">
                    <dt className="shrink-0 text-muted">{field}</dt>
                    <dd className="min-w-0 whitespace-pre-wrap break-words text-foreground">{typeof value === "string" ? value : JSON.stringify(value)}</dd>
                  </div>
                ))}
              </dl>
            </div>
            <AnswerFields tool={call.tool} answer={answerFor(group)} name={name} onChange={(answer) => update(group, answer)} />
            {siblings.length > group.length && parseAnswer(call.tool, answerFor(group)) && (
              <Button type="button" size="xs" variant="ghost" className="h-auto max-w-full whitespace-normal py-1 text-left" onClick={() => update(siblings, answerFor(group))}>
                Use this response for every {label} request
              </Button>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}
