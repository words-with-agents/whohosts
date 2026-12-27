import { hosts, type Host, type HostPaths } from "./host.ts";
import { t3codeAdapter } from "./t3code/index.ts";

/** A thread that names a worktree, as the host's state records it. */
export interface ThreadRow {
  path: string;
  title: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

/** What only the host's own files tell. The caller supplies the readers, so whohosts has no sqlite. */
export interface HostState {
  /** Every thread that names a worktree. `query` runs one SQL statement and returns its rows. */
  threads(query: (sql: string) => Record<string, unknown>[]): ThreadRow[];
  /** The absolute root of every live project. */
  projectRoots(query: (sql: string) => Record<string, unknown>[]): string[];
  /** The runtime version in use and the ones to keep. `read` takes a path under the host's own folder (`paths(home).home`). */
  versions(read: (file: string) => string | undefined): { active?: string; keep: string[] };
}

/** The kinds of notification a host writes into a session in the user's place. */
export type WakeKind = "pull" | "schedule" | "agent" | "relay" | "delegate" | "task" | "cancelled";

/** Options for reading the host's usage cache; see `HostSessions.usageCache`. */
export interface UsageCacheOptions {
  /** The agent host id whose transcripts to read, such as `claude-code`. */
  readonly agent: string;
  /** A cached file's session and project folder, or undefined to leave it out. */
  readonly file: (path: string) =>
    | {
        readonly id: string;
        readonly session: string;
        readonly subagent: boolean;
        readonly dir: string;
      }
    | undefined;
  /** The ids of the transcripts the caller listed itself, which count from those. */
  readonly native: ReadonlySet<string>;
  readonly rewrites?: boolean;
  readonly hours?: boolean;
  /** The seconds of work between a file's previous record time (undefined for its first) and this one. */
  readonly gap: (previous: number | undefined, now: number) => number;
}

/** What the host's files tell about the sessions of the agents it drives. The caller runs the SQL. */
export interface HostSessions {
  /** The host's provider ids that are agent hosts under another id, as `{ claudeAgent: "claude-code" }`. */
  readonly providers: Readonly<Record<string, string>>;
  /**
   * SQLite queries on `stateDb`. They bind `$since` (an ISO time, usage, usageBase and pulls),
   * `$scanCache` (usage, JSON array), `$native` (usage and usageBase, JSON array), optional
   * `$hasCache` (usageBase, `0` skips cache-only metadata branches; `1` or unbound includes them),
   * and `$github` (pulls). `usageBase` returns base rows plus compact metadata rows for `joinUsage`
   * to join with reduced cache rows in JS without passing `$scanCache` through SQLite. Columns are
   * named in each query.
   */
  readonly queries: {
    readonly usage: string;
    readonly usageBase?: string;
    readonly piSessions: string;
    readonly titles: string;
    readonly lineage: string;
    readonly pulls: string;
    readonly pullKeys: string;
  };
  /** Joins rows from `queries.usageBase` with reduced `usageCache` rows in JS, matching `queries.usage`. */
  readonly joinUsage?: (
    rows: readonly Readonly<Record<string, unknown>>[],
    sinceMs: number,
    scanCacheRows: unknown,
  ) => Record<string, string | number | null>[];
  /** The host's own cache of what it read from agents' transcripts, which outlives the transcripts. */
  readonly usageCache?: {
    /** The folder to list and the file name pattern to take the newest version by, under the host's home folder. */
    readonly locate: (home: string) => { dir: string; pattern: RegExp };
    /** Opens the cache from its bytes, once per scan. */
    readonly open: (bytes: Uint8Array) => unknown;
    /** Rows of what the cache holds for the files the caller did not list. Throws on an unknown version. */
    readonly reduce: (opened: unknown, options: UsageCacheOptions) => readonly object[];
    /** The cache's rows as store rows for `agent`, for when the state database is missing. */
    readonly standalone: (
      rows: unknown,
      sinceMs: number,
      agent: string,
    ) => Record<string, string | number | null>[];
    /** SQL that selects `fields` of a cache row (`value`, from `json_each($scanCache)`) as columns of the same names. */
    readonly columns: (fields: readonly string[]) => string;
  };
  /** How the host's own messages to an agent begin, in any session. */
  readonly wrappers: readonly RegExp[];
  /** How briefs written for delegates begin; a person can type them, so they count in driven sessions only. */
  readonly briefs: readonly RegExp[];
  /** How the host's notifications begin, by kind. */
  readonly wakes: readonly (readonly [RegExp, WakeKind])[];
}

/** An adapter: a host that is not one of the agents, with what only it needs. */
export interface Adapter {
  host: Host;
  /** Where the host keeps its files under `home`, an absolute folder. */
  paths(home: string): HostPaths;
  /** Reads the host's threads, projects and versions through the caller's readers. */
  state?: HostState;
  /** Reads the sessions of the agents the host drives. */
  sessions?: HostSessions;
}

export const adapters: readonly Adapter[] = [t3codeAdapter];

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, ...adapters.map((adapter) => adapter.host)];
