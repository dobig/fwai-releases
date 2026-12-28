import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import type { FeatureGuideContent } from "./featureGuideContent";
import { FwaiBotStage } from "./FwaiBotStage";

export const fwaiBotGuideContent: FeatureGuideContent = {
  Stage: FwaiBotStage,
  start: (router) => void openPersonalAgent(router),
};
