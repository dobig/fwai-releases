import { msg } from "gt-react-native";

/** What finds Labs → Plugins, the switch that turns plugins on, in the phone's Settings. */
export const FWAI_PLUGINS_LABS_KEYWORDS = [
  msg({ context: "settings search keyword" })`plugins`,
  msg({ context: "settings search keyword" })`extensions`,
];
