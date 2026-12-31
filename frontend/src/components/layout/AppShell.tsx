"use client";

import { usePathname } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { AppRail } from "@/components/layout/AppRail";
import { MobileNav } from "@/components/layout/MobileNav";
import { CommandPalette } from "@/components/layout/CommandPalette";
import { ShortcutsHelp, SHORTCUTS_HELP_EVENT } from "@/components/layout/ShortcutsHelp";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { hasOpenDialog, isEditableTarget, isInOverlay } from "@/lib/shortcuts";
import { isCanvasRoute } from "@/components/layout/nav-items";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const onCanvas = isCanvasRoute(pathname);
  // Chat embeds stay chromeless (public surface, no app chrome at all), but
  // canvas routes keep the command palette + shortcuts help — Cmd/Ctrl+K and
  // "?" must work on workflows.
  const isChatRoute = pathname.startsWith("/chat/");
  // The public landing page renders its own header/footer — no rail, no palette.
  const isLandingRoute = pathname === "/welcome";
  const isPublicRoute = isChatRoute || isLandingRoute;
  const chromeless = onCanvas || isPublicRoute;
  const [helpOpen, setHelpOpen] = useState(false);

  const openHelp = useCallback(() => setHelpOpen(true), []);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "?" || isEditableTarget(e.target) || isInOverlay(e.target) || hasOpenDialog()) return;
      e.preventDefault();
      setHelpOpen(true);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // The command palette (and other surfaces) open the shortcuts dialog via event.
  useEffect(() => {
    const handler = () => setHelpOpen(true);
    window.addEventListener(SHORTCUTS_HELP_EVENT, handler);
    return () => window.removeEventListener(SHORTCUTS_HELP_EVENT, handler);
  }, []);

  const content = (
    <>
      {!chromeless && (
        <>
          <a href="#main-content" className="skip-link">
            Skip to content
          </a>
          <AppRail onOpenShortcutsHelp={openHelp} />
          <MobileNav onOpenShortcutsHelp={openHelp} />
        </>
      )}
      <ErrorBoundary title="Something went wrong">
        <main id="main-content" tabIndex={-1} className={chromeless ? undefined : "app-main"}>
          {children}
        </main>
      </ErrorBoundary>
      {!isPublicRoute && (
        <>
          <CommandPalette />
          <ShortcutsHelp open={helpOpen} onOpenChange={setHelpOpen} onCanvas={onCanvas} />
        </>
      )}
    </>
  );

  return <div className="app-shell">{content}</div>;
}
