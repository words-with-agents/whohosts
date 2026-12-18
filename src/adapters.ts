import { hosts, type Host, type HostPaths } from "./host.ts";
import { t3codeAdapter } from "./t3code/index.ts";

/** An adapter: a host that is not one of the agents, with what only it needs. */
export interface Adapter {
  host: Host;
  /** Where the host keeps its files under `home`, an absolute folder. */
  paths(home: string): HostPaths;
}

export const adapters: readonly Adapter[] = [t3codeAdapter];

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, ...adapters.map((adapter) => adapter.host)];
