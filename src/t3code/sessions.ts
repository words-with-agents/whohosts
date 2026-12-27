import type { HostSessions } from "../adapters.ts";
import {
  cachedColumns,
  openScanCache,
  reduceScanCache,
  scanCachePath,
  standaloneCacheRows,
  type OpenedScanCache,
  type ScanCacheRow,
} from "./cache.ts";
import {
  joinUsage,
  lineageQuery,
  piSessionsQuery,
  providers,
  pullKeysQuery,
  pullsQuery,
  titlesQuery,
  usageBaseQuery,
  usageQuery,
} from "./queries.ts";

/** The cache's own provider ids for the agents it keeps transcripts of. */
const cacheProviders: Readonly<Record<string, string>> = {
  "claude-code": "claude",
  codex: "codex",
};

const providerOf = (agent: string) =>
  Object.entries(providers).find(([, id]) => id === agent)?.[0] ?? agent;

/** What T3 Code's own files tell about the sessions of the agents it drives. */
export const sessions: HostSessions = {
  providers,
  queries: {
    usage: usageQuery,
    usageBase: usageBaseQuery,
    piSessions: piSessionsQuery,
    titles: titlesQuery,
    lineage: lineageQuery,
    pulls: pullsQuery,
    pullKeys: pullKeysQuery,
  },
  joinUsage,
  usageCache: {
    locate: scanCachePath,
    open: openScanCache,
    reduce: (opened, { agent, ...options }) =>
      reduceScanCache(opened as OpenedScanCache, { ...options, provider: cacheProviders[agent]! }),
    standalone: (rows, sinceMs, agent) => standaloneCacheRows(rows, sinceMs, providerOf(agent)),
    columns: (fields) => cachedColumns(fields as (keyof ScanCacheRow)[]),
  },
  wrappers: [/^\[T3 Code: the agent in /u, /^Delegated task \(/u],
  briefs: [/^Act as the [\w -]{1,40} for this task\b/u, /^You generate concise /u],
  wakes: [
    [/^Update on pull request #\d+ \(\S+\), which T3 Code is watching for you:/u, "pull"],
    [
      /^Pull request #\d+ \(\S+\) (?:was merged into [^\n]*|was closed without merging), so T3 Code stopped watching it\./u,
      "pull",
    ],
    [/^T3 Code stopped watching pull request #\d+ \(\S+\) because /u, "pull"],
    [/^\[T3 Code: scheduled task /u, "schedule"],
    [/^\[T3 Code: the agent in /u, "agent"],
    [/^\[T3 Code: this message came through T3 Code's tools/u, "relay"],
    [
      /^Note: the (?:T3 server restarted|agent runtime process exited), and this background work was cancelled/u,
      "cancelled",
    ],
  ],
};
