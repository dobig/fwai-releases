// fwai: the state of the command palette's add-project hand-back (see fwaiProjectHandBack.ts):
// which palette session serves which caller, and how each end of the flow reaches it.
import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";

export interface FwaiProjectHandBack {
  readonly session: number;
  readonly environmentId: EnvironmentId;
}

let current:
  | (FwaiProjectHandBack & { readonly onProject: (ref: ScopedProjectRef) => void })
  | null = null;

/** The palette session `session` hands its project to `onProject`. */
export function startProjectHandBack(
  session: number,
  environmentId: EnvironmentId,
  onProject: (ref: ScopedProjectRef) => void,
): void {
  current = { session, environmentId, onProject };
}

/** The caller is gone: a project that arrives later is dropped, not handed to nobody. */
export function releaseProjectHandBack(session: number): void {
  if (current?.session === session) current = null;
}

/** The hand-back palette session `session` serves, if any. */
export function servedProjectHandBack(session: number): FwaiProjectHandBack | null {
  return current?.session === session ? { session, environmentId: current.environmentId } : null;
}

/**
 * Hands the project back; true when the flow serves a hand-back, so it opens no thread. Only a
 * project of the caller's environment is handed back, and only once.
 */
export function fwaiHandBackProject(
  handBack: FwaiProjectHandBack | null,
  projectRef: ScopedProjectRef,
): boolean {
  if (handBack === null) return false;
  const caller = current;
  if (caller?.session === handBack.session && projectRef.environmentId === caller.environmentId) {
    current = null;
    caller.onProject(projectRef);
  }
  return true;
}

/** A started clone is handed back before the palette closes, so the caller shows it at once. */
export function handBackClone(
  handBack: FwaiProjectHandBack | null,
  flow: { readonly environmentId: EnvironmentId },
  started: { readonly value: { readonly projectId: ScopedProjectRef["projectId"] } },
  setOpen: (open: boolean) => void,
): boolean {
  if (
    !fwaiHandBackProject(handBack, scopeProjectRef(flow.environmentId, started.value.projectId))
  ) {
    return false;
  }
  setOpen(false);
  return true;
}

/** Back from the flow's first view cancels it: the palette closes to the caller. */
export function fwaiHandBackCancel(
  handBack: FwaiProjectHandBack | null,
  viewCount: number,
  setOpen: (open: boolean) => void,
): boolean {
  if (handBack === null || viewCount > 1) return false;
  setOpen(false);
  return true;
}

/** A folder that is already a project (unarchived as usual) is handed back, then the view closes. */
export function fwaiHandBackExisting(
  handBack: FwaiProjectHandBack | null,
  project: { readonly environmentId: EnvironmentId; readonly id: ScopedProjectRef["projectId"] },
  closeProjectView: () => void,
): boolean {
  if (!fwaiHandBackProject(handBack, scopeProjectRef(project.environmentId, project.id))) {
    return false;
  }
  closeProjectView();
  return true;
}

/** A hand-back adds projects to its caller's environment only. */
export function fwaiHandBackEnvironmentOptions<T extends { readonly environmentId: EnvironmentId }>(
  handBack: FwaiProjectHandBack | null,
  options: T[],
): T[] {
  return handBack === null
    ? options
    : options.filter((option) => option.environmentId === handBack.environmentId);
}
