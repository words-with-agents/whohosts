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

/** An adapter: a host that is not one of the agents, with what only it needs. */
export interface Adapter {
  host: Host;
  /** Where the host keeps its files under `home`, an absolute folder. */
  paths(home: string): HostPaths;
  /** Reads the host's threads, projects and versions through the caller's readers. */
  state?: HostState;
}

export const adapters: readonly Adapter[] = [t3codeAdapter];

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, ...adapters.map((adapter) => adapter.host)];
