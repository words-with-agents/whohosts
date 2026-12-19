import { defineHost, type Host } from "../host.ts";

/** T3 Code, the app that starts coding agents in threads. A wrapper: it never runs the model itself. */
export const t3code: Host = defineHost({
  id: "t3-code",
  name: "T3 Code",
  role: "wrapper",
  prefix: ["t3-code"],
  weak: ["T3CODE_THREAD_ID"],
  env: { thread: "T3CODE_THREAD_ID" },
  envPrefixes: ["T3_", "T3CODE_"],
  // Jobs started from a T3 session share one slice. T3 starts its agents at an OOM score of 800 and
  // a job takes 1000, so the kernel kills the job first; t3-oom-guard leaves a marker when it does.
  resources: {
    slice: "app-t3code-fleetjobs.slice",
    oomScoreAdj: 800,
    childOomScoreAdj: 1000,
    guardMarker: "t3-oom-guard",
  },
});
