"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { Button } from "./button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  loadingLabel?: string;
  variant?: "default" | "destructive";
  preserveConfirmFocus?: boolean;
  onConfirm: () => void | Promise<void>;
  onCloseAutoFocus?: ComponentProps<typeof DialogContent>["onCloseAutoFocus"];
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  loadingLabel = "Working…",
  variant = "default",
  preserveConfirmFocus = false,
  onConfirm,
  onCloseAutoFocus,
}: ConfirmDialogProps) {
  const [loading, setLoading] = useState(false);

  const handleConfirm = async () => {
    if (loading) return;
    setLoading(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch {
      // A rejected confirm stays open. Callers toast the error; swallowing
      // here keeps the rejection from becoming an unhandled promise.
    } finally {
      setLoading(false);
    }
  };
  const Icon = variant === "destructive" ? AlertTriangle : CheckCircle2;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // Escape, the close button and overlay clicks must not abandon a pending confirm.
        if (!next && loading) return;
        onOpenChange(next);
      }}
    >
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 pr-8">
          <span
            className={
              variant === "destructive"
                ? "row-span-2 flex size-10 items-center justify-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive"
                : "row-span-2 flex size-10 items-center justify-center rounded-lg border border-primary/25 bg-primary-muted text-primary"
            }
            aria-hidden="true"
          >
            <Icon className="size-5" />
          </span>
          <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription className="col-start-2">{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={variant === "destructive" ? "destructive" : "default"}
            onClick={handleConfirm}
            disabled={loading && !preserveConfirmFocus}
            aria-disabled={loading && preserveConfirmFocus ? true : undefined}
            className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          >
            {loading ? loadingLabel : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
