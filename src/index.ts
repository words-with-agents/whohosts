export { defineHost, getHost, hosts, normalizeHostId } from "./host.ts";
export type { Host, HostPaths, Marker, Resources } from "./host.ts";
export { detectHost, hasMarker, hostByPrefix, isFalsy } from "./detect.ts";
export type { Detected, Detection, DetectOptions, Env, Via } from "./detect.ts";
