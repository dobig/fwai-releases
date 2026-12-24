import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  fwaiHandBackCancel,
  fwaiHandBackEnvironmentOptions,
  fwaiHandBackProject,
  releaseProjectHandBack,
  servedProjectHandBack,
  startProjectHandBack,
} from "./fwaiProjectHandBack.logic";

const env = EnvironmentId.make("env-1");
const otherEnv = EnvironmentId.make("env-2");
let nextSession = 1;

function start(onProject: (ref: ReturnType<typeof scopeProjectRef>) => void) {
  const session = nextSession++;
  startProjectHandBack(session, env, onProject);
  return servedProjectHandBack(session)!;
}

describe("fwaiHandBackProject", () => {
  it("hands back a project of the caller's environment, once", () => {
    const onProject = vi.fn();
    const handBack = start(onProject);
    const ref = scopeProjectRef(env, ProjectId.make("p1"));

    expect(fwaiHandBackProject(handBack, ref)).toBe(true);
    expect(fwaiHandBackProject(handBack, ref)).toBe(true);
    expect(onProject).toHaveBeenCalledOnce();
    expect(onProject).toHaveBeenCalledWith(ref);
  });

  it("never hands the caller a project of another environment", () => {
    const onProject = vi.fn();
    const handBack = start(onProject);

    expect(fwaiHandBackProject(handBack, scopeProjectRef(otherEnv, ProjectId.make("p2")))).toBe(
      true,
    );
    expect(onProject).not.toHaveBeenCalled();
    expect(fwaiHandBackProject(null, scopeProjectRef(env, ProjectId.make("p3")))).toBe(false);
  });

  it("drops a project once the caller has gone", () => {
    const onProject = vi.fn();
    const handBack = start(onProject);
    releaseProjectHandBack(handBack.session);

    expect(servedProjectHandBack(handBack.session)).toBeNull();
    expect(fwaiHandBackProject(handBack, scopeProjectRef(env, ProjectId.make("p4")))).toBe(true);
    expect(onProject).not.toHaveBeenCalled();
  });

  it("offers only the caller's environment while handing back", () => {
    const options = [{ environmentId: env }, { environmentId: otherEnv }];
    expect(fwaiHandBackEnvironmentOptions(start(vi.fn()), options)).toEqual([
      { environmentId: env },
    ]);
    expect(fwaiHandBackEnvironmentOptions(null, options)).toEqual(options);
  });

  it("closes the palette on back from the first view, not from a later one", () => {
    const handBack = start(vi.fn());
    const setOpen = vi.fn();
    expect(fwaiHandBackCancel(handBack, 2, setOpen)).toBe(false);
    expect(fwaiHandBackCancel(null, 1, setOpen)).toBe(false);
    expect(setOpen).not.toHaveBeenCalled();
    expect(fwaiHandBackCancel(handBack, 1, setOpen)).toBe(true);
    expect(setOpen).toHaveBeenCalledWith(false);
  });
});
