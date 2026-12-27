import { hosts, type Host } from "./host.ts";
import { t3code } from "./t3code/host.ts";

export { defineHost, getHost, hosts, normalizeHostId } from "./host.ts";
export type { Host, HostPaths, Marker, Resources } from "./host.ts";
export { detectHost, hasMarker, hostByPrefix, isFalsy } from "./detect.ts";
export type { Detected, Detection, DetectOptions, Env, Via } from "./detect.ts";

/** The agents and every adapter's host, for `detectHost(env, { hosts: allHosts })`. */
export const allHosts: readonly Host[] = [...hosts, t3code];
