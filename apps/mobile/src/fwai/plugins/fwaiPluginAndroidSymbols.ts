// fwai: Android drawings for the SF Symbols plugin icons use (fwaiPluginIcons.ts), so settings
// rows and lists can show a plugin's icon, and for the decision cards' icons. Spread into
// AppSymbol.android.tsx's table.
import { FWAI_DECISION_ANDROID_SYMBOLS } from "../decisionCard/fwaiDecisionAndroidSymbols";
import IconBolt from "@tabler/icons-react-native/IconBolt";
import IconBookmark from "@tabler/icons-react-native/IconBookmark";
import IconCalendar from "@tabler/icons-react-native/IconCalendar";
import IconChartBar from "@tabler/icons-react-native/IconChartBar";
import IconCompass from "@tabler/icons-react-native/IconCompass";
import IconDatabase from "@tabler/icons-react-native/IconDatabase";
import IconFlag from "@tabler/icons-react-native/IconFlag";
import IconLayoutKanban from "@tabler/icons-react-native/IconLayoutKanban";
import IconListCheck from "@tabler/icons-react-native/IconListCheck";
import IconPuzzle from "@tabler/icons-react-native/IconPuzzle";
// oxlint-disable-next-line t3code/no-sparkles-icon -- a plugin manifest's own "sparkles" icon id
import IconSparkles from "@tabler/icons-react-native/IconSparkles";
import IconStack2 from "@tabler/icons-react-native/IconStack2";

export const FWAI_PLUGIN_ANDROID_SYMBOLS = {
  "puzzlepiece.extension": IconPuzzle,
  "rectangle.split.3x1": IconLayoutKanban,
  "chart.bar": IconChartBar,
  bolt: IconBolt,
  calendar: IconCalendar,
  sparkles: IconSparkles,
  checklist: IconListCheck,
  "cylinder.split.1x2": IconDatabase,
  bookmark: IconBookmark,
  "location.north.circle": IconCompass,
  flag: IconFlag,
  "square.stack.3d.up": IconStack2,
  ...FWAI_DECISION_ANDROID_SYMBOLS,
} as const;
