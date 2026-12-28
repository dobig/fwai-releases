import { createFeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { createFeatureGuideRelay } from "@t3tools/client-runtime/fwai/guides/featureGuideRelay";
import { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import { FWAI_BOT_INVITE } from "@t3tools/client-runtime/fwai/guides/fwaiBotInvite";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { loadFeatureGuideContent } from "./featureGuideContent";
import { featureGuideStore } from "./featureGuideStore";
import { confirmFwaiBotInvitable } from "./fwaiBotInviteState";
import { hasOpenDialog, noOpenDialog } from "./openDialogs";

export const featureGuides = createFeatureGuideController({
  guides: FEATURE_GUIDES,
  end: "computer",
  store: featureGuideStore,
  relay: createFeatureGuideRelay(connectionAtomRuntime, appAtomRegistry),
  prepare: ({ id }) => loadFeatureGuideContent(id),
  confirm: async ({ id }) => id !== FWAI_BOT_INVITE.id || confirmFwaiBotInvitable(),
  cover: { present: hasOpenDialog, gone: noOpenDialog },
});
