import { createFeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { createFeatureGuideRelay } from "@t3tools/client-runtime/fwai/guides/featureGuideRelay";
import { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { loadFeatureGuideContent } from "./featureGuideContent";
import { featureGuideStore } from "./featureGuideStore";
import { hasOpenDialog, noOpenDialog } from "./openDialogs";

export const featureGuides = createFeatureGuideController({
  guides: FEATURE_GUIDES,
  end: "computer",
  store: featureGuideStore,
  relay: createFeatureGuideRelay(connectionAtomRuntime, appAtomRegistry),
  prepare: ({ id }) => loadFeatureGuideContent(id),
  cover: { present: hasOpenDialog, gone: noOpenDialog },
});
