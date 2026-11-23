"use client";

import { ExternalLink, ShieldAlert } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { PluginConfigurationField, PluginConfigurationValue } from "@/lib/plugin-api";

export function PluginSafetyNote({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-warning/25 bg-warning/10 p-3 text-xs leading-5 text-muted">
      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <p>
        <span className="font-medium text-foreground">Community code is never downloaded.</span>{" "}
        Packages are declarative and not publisher-verified. Review outbound URLs before enabling
        them. {compact ? "" : "HTTP and GraphQL requests use Aegis network safety checks."}
      </p>
    </div>
  );
}

export function PluginDestinations({ urls }: { urls: string[] }) {
  const destinations = Array.from(new Set(urls));
  if (destinations.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <p className="text-xs font-medium text-muted">Outbound destinations</p>
      <ul className="space-y-1 rounded-md border border-border bg-surface-input p-3">
        {destinations.map((url) => (
          <li key={url} className="flex items-start gap-2 break-all font-mono text-xs text-subtle">
            <ExternalLink className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            {url}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface PluginConfigurationFieldsProps {
  fields: PluginConfigurationField[];
  values: Record<string, PluginConfigurationValue>;
  onChange: (values: Record<string, PluginConfigurationValue>) => void;
  prefix: string;
}

export function initialPluginConfiguration(fields: PluginConfigurationField[]) {
  return Object.fromEntries(
    fields.filter((field) => field.default !== undefined && field.default !== null)
      .map((field) => [field.key, field.default as PluginConfigurationValue])
  );
}

export function PluginConfigurationFields({
  fields,
  values,
  onChange,
  prefix,
}: PluginConfigurationFieldsProps) {
  if (fields.length === 0) {
    return <p className="text-xs text-muted">This package has no install-time configuration.</p>;
  }
  return (
    <div className="space-y-3" aria-label="Plugin configuration">
      {fields.map((field) => {
        const id = `${prefix}-${field.key}`;
        const value = values[field.key];
        const update = (next: PluginConfigurationValue) => onChange({ ...values, [field.key]: next });
        return (
          <div key={field.key} className="space-y-1.5">
            <Label htmlFor={id} className="text-xs">
              {field.label}
              {field.required && <span className="ml-1 text-destructive" aria-label="required">*</span>}
            </Label>
            {field.description && <p className="text-xs leading-5 text-subtle">{field.description}</p>}
            {field.type === "boolean" ? (
              <div className="flex h-9 items-center">
                <Switch id={id} checked={value === true} onCheckedChange={update} />
              </div>
            ) : (
              <Input
                id={id}
                type={field.type === "number" ? "number" : field.type === "url" ? "url" : "text"}
                value={typeof value === "string" || typeof value === "number" ? value : ""}
                placeholder={field.placeholder || undefined}
                required={field.required}
                onChange={(event) => {
                  const raw = event.target.value;
                  if (raw === "") update(null);
                  else if (field.type === "number") {
                    const number = Number(raw);
                    update(Number.isFinite(number) ? number : null);
                  } else update(raw);
                }}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ManifestEditor({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Textarea
      id={id}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className="min-h-[360px] resize-y font-mono text-xs leading-5"
      spellCheck={false}
      aria-describedby={`${id}-help`}
    />
  );
}
