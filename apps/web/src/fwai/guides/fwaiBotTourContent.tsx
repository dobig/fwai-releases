// fwai: the tour of fwai Bot's window, for whoever has met it and whoever has not.
import type { FeatureTourContent } from "./featureGuideContent";
import { FwaiBotTour } from "./FwaiBotTour";

export const tourForMet: FeatureTourContent = {
  Tour: (props) => <FwaiBotTour {...props} met />,
};
export const tourForNew: FeatureTourContent = {
  Tour: (props) => <FwaiBotTour {...props} met={props.introduced} />,
};
