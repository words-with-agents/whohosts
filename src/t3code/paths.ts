import type { HostPaths } from "../host.ts";

/** The folders and files T3 Code keeps under a home folder. */
export interface T3Paths {
  /** `~/.t3`. */
  root: string;
  /** `~/.t3/userdata`. */
  userdata: string;
  /** The sqlite database that holds threads, their agents and their pull requests. */
  state: string;
  /** The database T3 Code used before `state`. */
  legacyState: string;
  /** One folder per project, each holding a thread's worktrees. */
  worktrees: string;
  scratch: string;
  /** The T3 runtime versions, one folder each. */
  runtimeVersions: string;
  /** The Antigravity ACP tool T3 installs. */
  antigravityAcp: string;
}

/** Where T3 Code keeps its files for `home`, an absolute folder joined with `/`. */
export function t3Paths(home: string): T3Paths {
  const root = `${home.length > 1 ? home.replace(/\/+$/u, "") : home}/.t3`;
  return {
    root,
    userdata: `${root}/userdata`,
    state: `${root}/userdata/statev2.sqlite`,
    legacyState: `${root}/userdata/state.sqlite`,
    worktrees: `${root}/worktrees`,
    scratch: `${root}/scratch`,
    runtimeVersions: `${root}/runtime/versions`,
    antigravityAcp: `${root}/tools/antigravity-acp`,
  };
}

/** T3 Code's folders in the shape every adapter gives. */
export function t3HostPaths(home: string): HostPaths {
  const paths = t3Paths(home);
  return {
    home: paths.root,
    worktrees: paths.worktrees,
    scratch: paths.scratch,
    stateDb: paths.state,
    legacyStateDb: paths.legacyState,
    runtimeVersions: paths.runtimeVersions,
    tools: { "antigravity-acp": paths.antigravityAcp },
  };
}
