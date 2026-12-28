import { hosts, type AdapterInfo, type Host } from "./host.ts";
import { t3code } from "./t3code/host.ts";
import { t3HostPaths } from "./t3code/paths.ts";

export { defineHost, getHost, hosts, normalizeHostId } from "./host.ts";
export type { AdapterInfo, Host, HostPaths, Marker, Resources } from "./host.ts";
export { detectHost, hasMarker, hostByPrefix, isFalsy } from "./detect.ts";
export type { Detected, Detection, DetectOptions, Env, Via } from "./detect.ts";

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, t3code];

/**
 * Each adapter's host, folders and what it can read. Unlike `adapters`, it carries no SQL, so a
 * browser bundle can read `adapterInfo[0].paths("/").stateDb`.
 */
export const adapterInfo: readonly AdapterInfo[] = [
  { host: t3code, paths: t3HostPaths, state: true, sessions: true },
];
