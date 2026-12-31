import { cn } from "@/lib/utils";

interface SectionCardProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Right-aligned header slot for counts, chips, or actions. */
  actions?: React.ReactNode;
  /** Remove body padding for flush lists/tables. */
  flush?: boolean;
  /**
   * `inset` sinks the header into the card (input-toned fill + mid hairline) for
   * panels whose header is a control strip rather than a title. Keeps `border-b`
   * so the compact-density selector still matches.
   */
  headerTone?: "plain" | "inset";
  id?: string;
  className?: string;
  headerClassName?: string;
  /** Extra classes for the body wrapper (flex sizing, custom gutters). */
  bodyClassName?: string;
  children: React.ReactNode;
}

/** The house section recipe: bordered surface card with a hairline header. */
export function SectionCard({
  title,
  description,
  actions,
  flush = false,
  headerTone = "plain",
  id,
  className,
  headerClassName,
  bodyClassName,
  children,
}: SectionCardProps) {
  return (
    <section
      id={id}
      className={cn(
        "surface-card rounded-lg border border-border bg-surface",
        id && "scroll-mt-6",
        className
      )}
    >
      <div
        className={cn(
          "flex items-start justify-between gap-3 border-b px-4 py-3",
          headerTone === "inset"
            ? "border-border-mid bg-surface-input"
            : "border-border",
          headerClassName
        )}
      >
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">{title}</h2>
          {description && <p className="mt-1 text-xs leading-5 text-muted">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className={cn(flush ? undefined : "p-4", bodyClassName)}>{children}</div>
    </section>
  );
}
