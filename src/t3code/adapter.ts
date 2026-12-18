import type { Adapter } from "../adapters.ts";
import { t3code } from "./host.ts";
import { t3Paths } from "./paths.ts";

/** The T3 Code adapter: its host row and its folders in the shape every adapter gives. */
export const t3codeAdapter: Adapter = {
  host: t3code,
  paths(home) {
    const paths = t3Paths(home);
    return {
      home: paths.root,
      worktrees: paths.worktrees,
      stateDb: paths.state,
      runtimeVersions: paths.runtimeVersions,
      tools: { "antigravity-acp": paths.antigravityAcp },
    };
  },
};
