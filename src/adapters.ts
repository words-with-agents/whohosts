import { hosts, type Host } from "./host.ts";
import { t3code } from "./t3code/index.ts";

/** An adapter: a host that is not one of the agents, with what only it needs. */
export interface Adapter {
  host: Host;
}

export const adapters: readonly Adapter[] = [{ host: t3code }];

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, ...adapters.map((adapter) => adapter.host)];
