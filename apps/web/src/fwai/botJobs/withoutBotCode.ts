// fwai: fwai Bot's window is about its jobs, not about code: nothing there leads to changes, issues or
// pull requests, whatever its folder holds or got linked to it.
import type { ScopedThreadRef, ThreadPullRequestLink } from "@t3tools/contracts";

interface CopiedThread {
  readonly threadRef: ScopedThreadRef;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
  readonly linkedPullRequestUrl?: string | null | undefined;
}

/** "Copy link" copies the thread. */
export const withoutBotCode = <Thread extends CopiedThread>(
  thread: Thread | null,
  isWindow: boolean,
): Thread | null =>
  thread !== null && isWindow
    ? { ...thread, pullRequests: [], linkedPullRequestUrl: null }
    : thread;

/** What the panel's menus and the shortcuts can open. */
export const botCodePanels = <
  Panels extends {
    readonly diffAvailable: boolean;
    readonly linkedItemsSurfaceAvailable: boolean;
    readonly pullRequestPanelTarget: object | null;
  },
>(
  panels: Panels,
  isWindow: boolean,
) =>
  isWindow
    ? { diffAvailable: false, linkedItemsSurfaceAvailable: false, pullRequestPanelTarget: null }
    : panels;

/** The branch a thread is held to: one left from before the jobs says nothing about the window. */
export const botThreadBranch = (branch: string | null, isWindow: boolean): string | null =>
  isWindow ? null : branch;

/** What the composer suggests of pull requests, over what it would. */
export const botComposerPullRequests = (isWindow: boolean) =>
  isWindow
    ? { pullRequestProjectId: null, pullRequestRepository: null, threadPullRequests: undefined }
    : {};
