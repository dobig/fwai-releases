// fwai: Android drawings for the decision cards' icons (FwaiDecisionCard.tsx). Spread into
// fwaiPluginAndroidSymbols.ts, which AppSymbol.android.tsx's table already takes in.
import IconHelpCircle from "@tabler/icons-react-native/IconHelpCircle";
import IconKey from "@tabler/icons-react-native/IconKey";
import IconShield from "@tabler/icons-react-native/IconShield";

export const FWAI_DECISION_ANDROID_SYMBOLS = {
  shield: IconShield,
  key: IconKey,
  "questionmark.circle": IconHelpCircle,
} as const;
