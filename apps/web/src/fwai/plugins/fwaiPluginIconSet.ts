// fwai: a plugin manifest's icon id as a Lucide icon. Loaded on demand by fwaiPluginIcons.tsx so
// these icons stay out of the startup chunks.
import type { FwaiPluginIconId } from "@t3tools/contracts";
import { createElement } from "react";
import {
  BookmarkIcon,
  CalendarIcon,
  ChartColumnIcon,
  CodeIcon,
  CompassIcon,
  DatabaseIcon,
  FlagIcon,
  FolderIcon,
  GlobeIcon,
  InboxIcon,
  KanbanIcon,
  LayersIcon,
  LayoutGridIcon,
  ListChecksIcon,
  type LucideIcon,
  PuzzleIcon,
  // oxlint-disable-next-line t3code/no-sparkles-icon -- a plugin manifest's own "sparkles" icon id
  SparklesIcon,
  SquareTerminalIcon,
  TimerIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";

const ICONS: Readonly<Record<FwaiPluginIconId, LucideIcon>> = {
  puzzle: PuzzleIcon,
  grid: LayoutGridIcon,
  kanban: KanbanIcon,
  chart: ChartColumnIcon,
  calendar: CalendarIcon,
  terminal: SquareTerminalIcon,
  bolt: ZapIcon,
  sparkles: SparklesIcon,
  checklist: ListChecksIcon,
  clock: TimerIcon,
  database: DatabaseIcon,
  globe: GlobeIcon,
  layers: LayersIcon,
  wrench: WrenchIcon,
  bookmark: BookmarkIcon,
  compass: CompassIcon,
  inbox: InboxIcon,
  folder: FolderIcon,
  code: CodeIcon,
  flag: FlagIcon,
};

export default function FwaiPluginIconSet(props: {
  readonly icon: FwaiPluginIconId | undefined;
  readonly className?: string;
}) {
  return createElement(ICONS[props.icon ?? "puzzle"] ?? PuzzleIcon, {
    "aria-hidden": true,
    ...(props.className === undefined ? {} : { className: props.className }),
  });
}
