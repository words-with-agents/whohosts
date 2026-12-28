import type { Adapter } from "../adapters.ts";
import { t3code } from "./host.ts";
import { projectRoots, threads, versions } from "./state.ts";
import { sessions } from "./sessions.ts";
import { t3HostPaths } from "./paths.ts";

/** The T3 Code adapter: its host row and its folders in the shape every adapter gives. */
export const t3codeAdapter: Adapter = {
  host: t3code,
  paths: t3HostPaths,
  state: { threads, projectRoots, versions },
  sessions,
};
