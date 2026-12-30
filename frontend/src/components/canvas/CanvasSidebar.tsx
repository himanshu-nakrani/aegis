"use client";

import { useEffect, useId, useState } from "react";
import { Database, GitCompare, History, Layers, PanelLeftClose, Sparkles } from "lucide-react";
import { NodePalette } from "@/components/canvas/NodePalette";
import type { DiffKind } from "@/components/canvas/VersionDiffView";
import type { NodeData, WorkflowVersion } from "@/types/workflow";
import { useResizablePanel } from "@/hooks/use-resizable-panel";
import { useReducedMotionStrict } from "@/components/motion";
import { motion } from "framer-motion";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/**
 * Cross-fades a tab panel's contents in place. The panel div itself stays
 * mounted (with its `hidden` attribute untouched) so query caches and scroll
 * state survive tab switches; only the inner contents fade.
 */
function TabPanelFade({ active, children }: { active: boolean; children: React.ReactNode }) {
  const reduce = useReducedMotionStrict();
  if (reduce) return <>{children}</>;
  return (
    <motion.div
      initial={false}
      animate={active ? { opacity: 1, y: 0 } : { opacity: 0, y: 4 }}
      transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
    >
      {children}
    </motion.div>
  );
}

function loadPanel<Props extends object>(load: () => Promise<React.ComponentType<Props>>) {
  let loaded: React.ComponentType<Props> | undefined;
  let pending: Promise<React.ComponentType<Props>> | undefined;
  function preload() {
    pending ??= load().then(
      (component) => (loaded = component),
      (error: unknown) => {
        pending = undefined;
        throw error;
      },
    );
    return pending;
  }

  function Panel(props: Props) {
    const [Component, setComponent] = useState(() => loaded);
    const [failure, setFailure] = useState<{ error: unknown }>();
    useEffect(() => {
      if (Component) return;
      let cancelled = false;
      void preload().then(
        (component) => { if (!cancelled) setComponent(() => component); },
        (error: unknown) => { if (!cancelled) setFailure({ error }); },
      );
      return () => { cancelled = true; };
    }, [Component]);
    if (failure) throw failure.error;
    return Component ? <Component {...props} /> : null;
  }

  return { Panel, preload };
}

const data = loadPanel(() => import("@/components/canvas/WorkflowDataPanel").then((m) => m.WorkflowDataPanel));
const quality = loadPanel(() => import("@/components/canvas/WorkflowQualityPanel").then((m) => m.WorkflowQualityPanel));
const versions = loadPanel(() => import("@/components/canvas/VersionHistory").then((m) => m.VersionHistory));
const compare = loadPanel(() => import("@/components/runs/RunComparison").then((m) => m.RunComparison));
const lazyPanels = { data, quality, versions, compare };

/** The tool set currently exposed by the canvas workspace. */
export type CanvasSidebarTab = "nodes" | "data" | "quality" | "versions" | "compare";

interface CanvasSidebarProps {
  activeTab: CanvasSidebarTab;
  onTabChange: (tab: CanvasSidebarTab) => void;
  /** Collapse the docked panel back to the canvas (hides this sidebar). */
  onCollapse?: () => void;
  onAddNode: (data: NodeData) => void;
  workflowId: string;
  currentVersionId?: string;
  onSelectVersion: (version: WorkflowVersion) => void;
  onDiffHighlight?: (highlights: Record<string, DiffKind> | null) => void;
  /** Unsaved canvas edits exist. */
  dirty?: boolean;
}

const tabs: Array<{ id: CanvasSidebarTab; label: string; icon: React.ElementType }> = [
  { id: "nodes", label: "Nodes", icon: Layers },
  { id: "data", label: "Data", icon: Database },
  { id: "quality", label: "Quality", icon: Sparkles },
  { id: "versions", label: "Versions", icon: History },
  { id: "compare", label: "Compare", icon: GitCompare },
];

export function CanvasSidebar({
  activeTab,
  onTabChange,
  onCollapse,
  onAddNode,
  workflowId,
  currentVersionId,
  onSelectVersion,
  onDiffHighlight,
  dirty,
}: CanvasSidebarProps) {
  const sidebarId = useId();
  const [mountedTabs, setMountedTabs] = useState(() => new Set<CanvasSidebarTab>(["nodes", activeTab]));
  if (!mountedTabs.has(activeTab)) {
    setMountedTabs(new Set(mountedTabs).add(activeTab));
  }
  const tabId = (id: CanvasSidebarTab) => `canvas-tab-${sidebarId}-${id}`;
  const panelId = (id: CanvasSidebarTab) => `canvas-panel-${sidebarId}-${id}`;
  const preloadTab = (tab: CanvasSidebarTab) => {
    if (tab !== "nodes") void lazyPanels[tab].preload().catch(() => {});
  };
  const { width, handleProps } = useResizablePanel({
    storageKey: "aegis:panel:left",
    defaultWidth: 320,
    min: 240,
    max: 420,
    side: "left",
  });
  const body = (
    <Tabs
      value={activeTab}
      onValueChange={(v) => onTabChange(v as CanvasSidebarTab)}
      className="flex min-h-0 flex-1 gap-0"
    >
      <div
        {...handleProps}
        className="focus-ring group absolute inset-y-0 -right-px z-10 block w-[3px] cursor-col-resize bg-transparent transition-colors duration-1 hover:bg-primary/30 active:bg-primary/30"
      />

      <div className="space-y-2 border-b border-border p-2 pb-0">
        <div className="flex h-6 items-center justify-between gap-2 px-1">
          <h2 className="text-xs font-semibold text-muted">Workflow tools</h2>
          {onCollapse && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={onCollapse}
                  aria-label="Hide workflow tools"
                >
                  <PanelLeftClose className="size-4" strokeWidth={1.75} aria-hidden />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Hide workflow tools</TooltipContent>
            </Tooltip>
          )}
        </div>
        <TabsList
          aria-label="Workflow tools"
          variant="line"
          className="grid w-full min-w-0 grid-cols-5 gap-0.5 shadow-none"
        >
          {tabs.map(({ id, label, icon: Icon }) => (
            <Tooltip key={id}>
              <TooltipTrigger asChild>
                <span className="block min-w-0">
                  <TabsTrigger
                    value={id}
                    id={tabId(id)}
                    aria-label={label}
                    aria-controls={panelId(id)}
                    onPointerEnter={() => preloadTab(id)}
                    onFocus={() => preloadTab(id)}
                    className="h-9 w-full min-w-0 gap-1 px-0 py-2 text-xs font-medium leading-4 tracking-normal"
                  >
                    <Icon className={width < 320 ? "size-4" : "hidden"} strokeWidth={1.75} aria-hidden />
                    <span className={width < 320 ? "sr-only" : "max-w-full truncate"}>{label}</span>
                  </TabsTrigger>
                </span>
              </TooltipTrigger>
              <TooltipContent side="bottom">{label}</TooltipContent>
            </Tooltip>
          ))}
        </TabsList>
      </div>

        <div className="relative flex-1 overflow-y-auto p-3">
          <div
            role="tabpanel"
            id={panelId("nodes")}
            aria-labelledby={tabId("nodes")}
            hidden={activeTab !== "nodes"}
            className={activeTab !== "nodes" ? "hidden" : undefined}
          >
            <TabPanelFade active={activeTab === "nodes"}>
              <NodePalette onAddNode={onAddNode} />
            </TabPanelFade>
          </div>
          <div
            role="tabpanel"
            id={panelId("data")}
            aria-labelledby={tabId("data")}
            hidden={activeTab !== "data"}
            className={activeTab !== "data" ? "hidden" : undefined}
          >
            {mountedTabs.has("data") && (
              <TabPanelFade active={activeTab === "data"}>
                <data.Panel workflowId={workflowId} active={activeTab === "data"} />
              </TabPanelFade>
            )}
          </div>
          <div
            role="tabpanel"
            id={panelId("quality")}
            aria-labelledby={tabId("quality")}
            hidden={activeTab !== "quality"}
            className={activeTab !== "quality" ? "hidden" : undefined}
          >
            {mountedTabs.has("quality") && (
              <TabPanelFade active={activeTab === "quality"}>
                <quality.Panel workflowId={workflowId} currentVersionId={currentVersionId} active={activeTab === "quality"} />
              </TabPanelFade>
            )}
          </div>
          <div
            role="tabpanel"
            id={panelId("versions")}
            aria-labelledby={tabId("versions")}
            hidden={activeTab !== "versions"}
            className={activeTab !== "versions" ? "hidden" : undefined}
          >
            {mountedTabs.has("versions") && (
              <TabPanelFade active={activeTab === "versions"}>
                <versions.Panel
                  embedded
                  workflowId={workflowId}
                  currentVersionId={currentVersionId}
                  onSelectVersion={onSelectVersion}
                  onDiffHighlight={onDiffHighlight}
                  dirty={dirty}
                />
              </TabPanelFade>
            )}
          </div>
          <div
            role="tabpanel"
            id={panelId("compare")}
            aria-labelledby={tabId("compare")}
            hidden={activeTab !== "compare"}
            className={activeTab !== "compare" ? "hidden" : undefined}
          >
            {mountedTabs.has("compare") && (
              <TabPanelFade active={activeTab === "compare"}>
                <compare.Panel embedded workflowId={workflowId} active={activeTab === "compare"} />
              </TabPanelFade>
            )}
          </div>
      </div>
    </Tabs>
  );

  return (
    <div
      style={{ width }}
      className="relative flex shrink-0 flex-col border-r border-border bg-surface-elevated"
    >
      {body}
    </div>
  );
}
