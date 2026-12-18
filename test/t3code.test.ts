import { describe, expect, it } from "vite-plus/test";
import { adapters, allHosts } from "../src/adapters.ts";
import { t3code, t3codeAdapter, t3Paths } from "../src/t3code/index.ts";

describe("t3code adapter", () => {
  it("is the first adapter", () => {
    expect(adapters.map((adapter) => adapter.host.id)).toEqual(["t3-code"]);
    expect(allHosts.at(-1)).toBe(t3code);
  });

  it("gives its paths in the shape every adapter gives", () => {
    expect(adapters[0]).toBe(t3codeAdapter);
    expect(adapters[0]!.paths("/home/u")).toEqual({
      home: "/home/u/.t3",
      worktrees: "/home/u/.t3/worktrees",
      stateDb: "/home/u/.t3/userdata/statev2.sqlite",
      runtimeVersions: "/home/u/.t3/runtime/versions",
      tools: { "antigravity-acp": "/home/u/.t3/tools/antigravity-acp" },
    });
  });

  it("keeps the resource policy jobs run under", () => {
    expect(t3code.role).toBe("wrapper");
    expect(t3code.resources).toEqual({
      slice: "app-t3code-fleetjobs.slice",
      oomScoreAdj: 800,
      childOomScoreAdj: 1000,
      guardMarker: "t3-oom-guard",
    });
    expect(t3code.envPrefixes).toEqual(["T3_", "T3CODE_"]);
  });

  it("places its files under ~/.t3", () => {
    expect(t3Paths("/home/u/")).toEqual({
      root: "/home/u/.t3",
      userdata: "/home/u/.t3/userdata",
      state: "/home/u/.t3/userdata/statev2.sqlite",
      worktrees: "/home/u/.t3/worktrees",
      scratch: "/home/u/.t3/scratch",
      runtimeVersions: "/home/u/.t3/runtime/versions",
      antigravityAcp: "/home/u/.t3/tools/antigravity-acp",
    });
  });
});
