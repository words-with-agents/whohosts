import { getHost, hosts, type Host, type Marker } from "./host.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** How a host was recognized. `AGENT` is the bare variable some tools set to a host's name. */
export type Via = "AI_AGENT" | "strong" | "weak" | "AGENT";

/** A host found in the environment, with what its env vars say about this session. */
export interface Detected {
  host: Host;
  via: Via;
  /** The variable that matched. */
  marker: string;
  sessionId?: string;
  threadId?: string;
  effort?: string;
  version?: string;
}

export interface DetectOptions {
  /** The rows to detect from; the agents by default. A caller adds adapters' wrappers here. */
  hosts?: readonly Host[];
  /** Whether weak markers count. A caller turns them off on a TTY or in CI. Default true. */
  weak?: boolean;
}

export interface Detection {
  /** The agent running the command. */
  agent?: Detected;
  /** The wrapper that started the agent, such as an app. */
  wrapper?: Detected;
}

const falsy = new Set(["", "0", "false", "no", "off"]);

/** True when the value is unset or one of `0`, `false`, `no`, `off` or empty, trimmed and in any case. */
export function isFalsy(value: string | undefined): boolean {
  return value === undefined || falsy.has(value.trim().toLowerCase());
}

/** Whether the env carries the marker. */
export function hasMarker(env: Env, marker: Marker): boolean {
  if (typeof marker === "string") return !isFalsy(env[marker]);
  return env[marker[0]]?.trim() === marker[1];
}

const markerName = (marker: Marker) => (typeof marker === "string" ? marker : marker[0]);

/** The host whose `AI_AGENT` prefix is the longest match for `value`, followed by `_`, `-` or the end. */
export function hostByPrefix(value: string, list: readonly Host[] = hosts): Host | undefined {
  const lower = value.toLowerCase();
  let best: { host: Host; length: number } | undefined;
  for (const host of list) {
    for (const prefix of host.detect.prefix) {
      const next = lower[prefix.length];
      const bounded = next === undefined || next === "_" || next === "-";
      if (bounded && lower.startsWith(prefix) && prefix.length > (best?.length ?? 0)) {
        best = { host, length: prefix.length };
      }
    }
  }
  return best?.host;
}

function read(env: Env, name: string | undefined): string | undefined {
  const value = name === undefined ? undefined : env[name]?.trim();
  return value === "" ? undefined : value;
}

function found(env: Env, host: Host, via: Via, marker: string): Detected {
  const values = {
    sessionId: read(env, host.env.session),
    threadId: read(env, host.env.thread),
    effort: read(env, host.env.effort),
    version: read(env, host.env.version),
  };
  return {
    host,
    via,
    marker,
    ...Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)),
  };
}

function markerHit(env: Env, list: readonly Host[], tier: "strong" | "weak"): Detected | undefined {
  for (const host of list) {
    const marker = host.detect[tier].find((candidate) => hasMarker(env, candidate));
    if (marker !== undefined) return found(env, host, tier, markerName(marker));
  }
  return undefined;
}

function splitHosts(list: readonly Host[]) {
  const agents: Host[] = [];
  const wrappers: Host[] = [];
  // Small registries are cheaper to scan directly. Keep larger inventories linear.
  const large = list.length > 32;
  for (const host of large ? new Set(list) : list) {
    const group = host.role === "agent" ? agents : wrappers;
    if (large || !group.includes(host)) group.push(host);
  }
  return { agents, wrappers };
}

/**
 * Which agent runs the command, and which wrapper started it. An agent comes from `AI_AGENT` when
 * it is set, which opts out when falsy; else from a strong marker, then a weak one when
 * `options.weak` allows it, then a bare `AGENT` that names a host. A wrapper comes from any of its
 * markers, since it is no reason to doubt an agent. Reads only `env`.
 */
export function detectHost(env: Env, options: DetectOptions = {}): Detection {
  const { agents, wrappers } = options.hosts
    ? splitHosts(options.hosts)
    : { agents: hosts, wrappers: [] };
  const wrapper = markerHit(env, wrappers, "strong") ?? markerHit(env, wrappers, "weak");

  const result = (agent: Detected | undefined): Detection => ({
    ...(agent ? { agent } : {}),
    ...(wrapper ? { wrapper } : {}),
  });

  if (env.AI_AGENT !== undefined) {
    if (isFalsy(env.AI_AGENT)) return result(undefined);
    const declared = hostByPrefix(env.AI_AGENT.trim(), agents);
    return result(declared && found(env, declared, "AI_AGENT", "AI_AGENT"));
  }
  const strong = markerHit(env, agents, "strong");
  if (strong) return result(strong);
  if (options.weak ?? true) {
    const weak = markerHit(env, agents, "weak");
    if (weak) return result(weak);
    if (!isFalsy(env.AGENT)) {
      const named = env.AGENT === undefined ? undefined : getHost(env.AGENT, agents);
      if (named) return result(found(env, named, "AGENT", "AGENT"));
    }
  }
  return result(undefined);
}
