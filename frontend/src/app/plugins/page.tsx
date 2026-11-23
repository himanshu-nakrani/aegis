"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, Package, Search } from "lucide-react";
import { toast } from "sonner";
import { InstallPluginDialog } from "@/components/plugins/InstallPluginDialog";
import { InstalledPlugins } from "@/components/plugins/InstalledPlugins";
import { PluginPublisher } from "@/components/plugins/PluginPublisher";
import { ApiConnectionState } from "@/components/ui/connection-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { FilterChip } from "@/components/ui/filter-chip";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/ui/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Page } from "@/components/layout/Page";
import {
  invalidatePluginQueries,
  pluginApi,
  pluginQueryKeys,
  type PluginSummary,
} from "@/lib/plugin-api";

function PluginCard({
  plugin,
  onInstall,
}: {
  plugin: PluginSummary;
  onInstall: (plugin: PluginSummary) => void;
}) {
  const installed = Boolean(plugin.installed_release_id);
  return (
    <Card className="flex h-full flex-col gap-4 p-5 transition-colors hover:border-border-strong">
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-3">
          <h2 className="text-base font-semibold leading-6 text-foreground">{plugin.name}</h2>
          <Badge variant={installed ? "success" : "outline"}>{installed ? `Installed v${plugin.installed_version}` : `v${plugin.version}`}</Badge>
        </div>
        <p className="line-clamp-3 text-sm leading-6 text-muted">{plugin.description}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Badge variant="outline">{plugin.category}</Badge>
        <Badge variant="outline">{plugin.node_count} nodes</Badge>
        <Badge variant="warning">Community · unverified</Badge>
      </div>
      <div className="space-y-1 text-xs text-subtle">
        <p>By {plugin.publisher.name}</p>
        <p>{plugin.install_count} installs · {plugin.license}</p>
      </div>
      <div className="mt-auto flex items-center justify-between gap-3 border-t border-border-mid pt-3.5">
        <span className="min-w-0 truncate font-mono text-xs text-muted">{plugin.slug}</span>
        {installed ? (
          <span className="shrink-0 text-xs text-muted">Manage in Installed</span>
        ) : (
          <Button size="sm" variant="outline" onClick={() => onInstall(plugin)} className="shrink-0 gap-1.5">
            <Download className="h-3.5 w-3.5" />Review & install
          </Button>
        )}
      </div>
    </Card>
  );
}

function DiscoverPlugins({
  refreshToken,
  onChanged,
}: {
  refreshToken: number;
  onChanged: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [category, setCategory] = useState("all");
  const [installing, setInstalling] = useState<PluginSummary | null>(null);

  useEffect(() => {
    const handle = window.setTimeout(() => setDebouncedSearch(search.trim()), 250);
    return () => window.clearTimeout(handle);
  }, [search]);

  const { data: plugins = [], isLoading, isError, error, refetch } = useQuery({
    queryKey: [...pluginQueryKeys.marketplace(debouncedSearch, category), refreshToken],
    queryFn: () => pluginApi.list(debouncedSearch, category),
  });
  const categories = useMemo(() => Array.from(new Set(plugins.map((plugin) => plugin.category))).sort(), [plugins]);

  if (isError) {
    return (
      <ApiConnectionState
        description="Community packages could not be loaded. Check the API target, then retry."
        error={error}
        onRetry={() => { void refetch(); }}
      />
    );
  }

  return (
    <div className="space-y-5">
      <section className="space-y-4" aria-label="Search community plugins">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden="true" />
            <Input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search packages, nodes, or publishers"
              aria-label="Search plugins"
              className="pl-9"
            />
          </div>
          <p className="text-xs text-muted tabular-nums" role="status" aria-live="polite">
            {plugins.length} package{plugins.length === 1 ? "" : "s"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 border-t border-border-mid pt-4">
          <FilterChip label="All" active={category === "all"} onClick={() => setCategory("all")} />
          {categories.map((entry) => (
            <FilterChip key={entry} label={entry} active={category === entry} onClick={() => setCategory(entry)} />
          ))}
        </div>
      </section>
      {isLoading ? (
        <div className="grid gap-3 lg:grid-cols-2">
          {Array.from({ length: 4 }).map((_, index) => (
            <div key={index} className="surface-card h-52 rounded-lg border border-border bg-surface p-5">
              <div className="skeleton h-5 w-2/3" />
              <div className="mt-4 skeleton h-4 w-full" />
              <div className="mt-2 skeleton h-4 w-5/6" />
            </div>
          ))}
        </div>
      ) : plugins.length === 0 ? (
        <EmptyState
          icon={Package}
          title={search || category !== "all" ? "No matching packages" : "No community packages yet"}
          description={search || category !== "all" ? "Try another search or category." : "Published declarative packages will appear here."}
          action={(search || category !== "all") ? <Button variant="outline" size="sm" onClick={() => { setSearch(""); setCategory("all"); }}>Clear filters</Button> : undefined}
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {plugins.map((plugin) => <PluginCard key={plugin.id} plugin={plugin} onInstall={setInstalling} />)}
        </div>
      )}
      <InstallPluginDialog
        plugin={installing}
        open={Boolean(installing)}
        onOpenChange={(open) => { if (!open) setInstalling(null); }}
        onInstalled={async () => {
          await onChanged();
          await queryClient.invalidateQueries({ queryKey: ["plugins", "detail"] });
        }}
      />
    </div>
  );
}

export default function PluginsPage() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState("discover");
  const [refreshToken, setRefreshToken] = useState(0);
  const installedQuery = useQuery({
    queryKey: pluginQueryKeys.installed,
    queryFn: pluginApi.listInstalled,
  });
  const draftsQuery = useQuery({
    queryKey: pluginQueryKeys.drafts,
    queryFn: pluginApi.listDrafts,
  });

  const changed = async () => {
    await invalidatePluginQueries(queryClient);
    await Promise.all([installedQuery.refetch(), draftsQuery.refetch()]);
    setRefreshToken((value) => value + 1);
  };

  if ((tab === "installed" && installedQuery.isError) || (tab === "drafts" && draftsQuery.isError)) {
    const activeError = tab === "installed" ? installedQuery.error : draftsQuery.error;
    return (
      <div className="page-container">
        <ApiConnectionState
          description="Your plugin data could not be loaded. Check the API target and authentication, then retry."
          error={activeError}
          onRetry={() => void changed().catch((reason) => toast.error(reason instanceof Error ? reason.message : "Retry failed"))}
        />
      </div>
    );
  }

  return (
    <Page>
      <PageHeader
        title="Community plugins"
        description="Discover and publish bounded declarative nodes built on Aegis runtime adapters."
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Plugin views" className="w-full sm:w-fit">
          <TabsTrigger value="discover">Discover</TabsTrigger>
          <TabsTrigger value="installed">Installed{installedQuery.data ? ` (${installedQuery.data.length})` : ""}</TabsTrigger>
          <TabsTrigger value="drafts">My packages{draftsQuery.data ? ` (${draftsQuery.data.length})` : ""}</TabsTrigger>
        </TabsList>
        <TabsContent value="discover" className="mt-5">
          <DiscoverPlugins refreshToken={refreshToken} onChanged={changed} />
        </TabsContent>
        <TabsContent value="installed" className="mt-5 space-y-4">
          {installedQuery.isLoading ? (
            <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted" />
          ) : (
            <InstalledPlugins installations={installedQuery.data || []} onChanged={changed} />
          )}
        </TabsContent>
        <TabsContent value="drafts" className="mt-5 space-y-4">
          {draftsQuery.isLoading ? (
            <Loader2 className="mx-auto h-5 w-5 animate-spin text-muted" />
          ) : (
            <PluginPublisher drafts={draftsQuery.data || []} onChanged={changed} />
          )}
        </TabsContent>
      </Tabs>
    </Page>
  );
}
