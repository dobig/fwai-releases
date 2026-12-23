// fwai: the order Settings' T3 Connect switch links and unlinks in, apart from the web modules it
// runs on so it can be tested: every permission is checked before anything is dropped.
import type {
  EnvironmentCloudLinkStateResult,
  FwaiClientConnectLinkOperation,
} from "@t3tools/contracts";

export interface FwaiConnectLinkSteps {
  /** `relay:read` and `relay:write` on the environment. */
  readonly canManage: () => boolean;
  /** `relay:configure`, which (re)linking needs. */
  readonly canConfigure: () => boolean;
  /** This app's account token, or null when signed out. */
  readonly accountToken: () => Promise<string | null>;
  readonly readState: () => Promise<EnvironmentCloudLinkStateResult>;
  /** Linked through another relay stage, which this one can only drop locally. */
  readonly isForeign: (state: EnvironmentCloudLinkStateResult) => boolean;
  /** Whether a managed tunnel needs a new link, as `cloudChangeReplacesLink` decides. */
  readonly needsLink: (state: EnvironmentCloudLinkStateResult) => boolean;
  readonly unlink: (accountToken: string | null) => Promise<void>;
  readonly link: (accountToken: string) => Promise<void>;
  readonly setPublish: (publishAgentActivity: boolean) => Promise<void>;
  /** Refreshes Settings' link state and the relay lists, whatever happened. */
  readonly refresh: () => void;
}

export async function runFwaiConnectLinkSteps(
  steps: FwaiConnectLinkSteps,
  operation: FwaiClientConnectLinkOperation,
): Promise<{ readonly linked: boolean }> {
  if (!steps.canManage()) {
    throw new Error("This connection may not manage fwai Connect for the environment.");
  }
  const accountToken = await steps.accountToken();
  try {
    if (operation === "disconnect") {
      await steps.unlink(accountToken);
      // Over the Connect tunnel, the unlink just ended the route a read would take.
      return { linked: false };
    } else {
      if (accountToken === null) throw new Error("Sign in to fwai in this app first.");
      const state = await steps.readState();
      const foreign = state.linked && steps.isForeign(state);
      if (foreign || steps.needsLink(state)) {
        if (!steps.canConfigure()) {
          throw new Error(
            "This connection needs the relay configuration permission to link fwai Connect.",
          );
        }
        if (foreign) await steps.unlink(null);
        await steps.link(accountToken);
      }
      await steps.setPublish(state.publishAgentActivity);
    }
  } finally {
    steps.refresh();
  }
  return { linked: (await steps.readState()).linked };
}
