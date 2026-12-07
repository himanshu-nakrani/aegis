import { Button } from "@/components/ui/button";

/**
 * Compact inline failure row. A failed read must never fall through to an empty
 * state — "you have none of these" is a different (and alarming) claim than "we
 * couldn't reach the API".
 *
 * `message` is the short human claim; `detail` carries the raw error text on the
 * message's `title` so it stays inspectable without crowding the row.
 */
export function InlineQueryError({
  message,
  onRetry,
  detail,
  retryLabel = "Retry",
  retryState,
}: {
  message: string;
  onRetry: () => void;
  detail?: string;
  retryLabel?: string;
  retryState?: "idle" | "retrying" | "failed";
}) {
  const retrying = retryState === "retrying";
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/25 bg-destructive/10 px-2.5 py-1.5">
      <p className="text-xs text-destructive" title={detail}>
        {message}
      </p>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        aria-disabled={retrying || undefined}
        onClick={() => { if (!retrying) onRetry(); }}
      >
        {retrying ? "Retrying…" : retryLabel}
      </Button>
      {retryState !== undefined && (
        <span role="status" className="sr-only">
          {retrying ? "Retry in progress" : retryState === "failed" ? "Retry failed. Try again." : ""}
        </span>
      )}
    </div>
  );
}
