// fwai: how fwai Bot's jobs look on the phone: the Agents sheet's dots, two lines and connectors.
import {
  JOB_COPY,
  jobReasonText,
  jobStateText,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  jobTone,
  shortChain,
  type FwaiJobRow,
  type FwaiJobTone,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { FwaiJobSummary } from "@t3tools/contracts";
import { type M, useGT, useMessages } from "gt-react-native";
import { cloneElement, Fragment, type ReactElement } from "react";
import { Pressable, View, type GestureResponderEvent } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { TREE_TEXT_INSET, TreeBranch } from "../../components/ui/TreeRow";
import {
  TreeRowBody,
  TreeRowControls,
  TreeRowDisclosure,
} from "../../components/ui/TreeRow.shared";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import {
  SUBAGENT_TONE_TEXT_CLASS,
  SubagentStatusDot,
} from "../../features/threads/SubagentStatusDot";
import type { SubagentRowTone } from "../../features/threads/threadAgentsPresentation";
import { MetaSeparator } from "../../features/threads/ThreadWorkflowGroup";
import { cn } from "../../lib/cn";
import { jobAgo, jobWaited, useJobMoment } from "./jobTime";
import type { JobMenuItem } from "./useJobActions";

/** `warning` is what waits for the user or may need a look; the others are the Agents sheet's. */
export type JobDotTone = SubagentRowTone | "warning";

const DOT_TONE: Record<FwaiJobTone, JobDotTone> = {
  waiting_for_user: "warning",
  stuck: "warning",
  running: "working",
  done: "completed",
  error: "failed",
  external: "stopped",
  parked: "stopped",
  dropped: "stopped",
};
/** What ran when the connection was lost may have ended since. */
export const jobDotTone = (job: FwaiJobSummary, online: boolean): JobDotTone =>
  !online && job.state === "running" ? "stopped" : DOT_TONE[jobTone(job)];

export function JobDot({ tone }: { readonly tone: JobDotTone }) {
  return tone === "warning" ? (
    <View className="size-2 shrink-0 rounded-full bg-warning-foreground" />
  ) : (
    <SubagentStatusDot tone={tone} placement="sheet" halo />
  );
}

/** The second line: the state in its colour, then short notes and the project. */
export function JobMeta(props: {
  readonly tone: JobDotTone;
  readonly status: string;
  readonly notes?: ReadonlyArray<string>;
  readonly project?: string | undefined;
}) {
  return (
    <>
      <Text
        textRole="label"
        className={cn(
          "shrink-0 font-t3-medium",
          props.tone === "warning"
            ? "text-warning-foreground"
            : SUBAGENT_TONE_TEXT_CLASS[props.tone],
        )}
      >
        {props.status}
      </Text>
      {props.notes?.map((note) => (
        <Fragment key={note}>
          <MetaSeparator />
          <Text
            textRole="label"
            numberOfLines={1}
            className="shrink tabular-nums text-foreground-muted"
          >
            {note}
          </Text>
        </Fragment>
      ))}
      {props.project === undefined ? null : (
        <>
          <MetaSeparator />
          <SymbolView name="folder" size={11} tintColorClassName="accent-icon-muted" />
          <Text textRole="label" numberOfLines={1} className="min-w-0 shrink text-foreground-muted">
            {props.project}
          </Text>
        </>
      )}
    </>
  );
}

export function useJobWords(now: number, online: boolean) {
  const m = useMessages();
  const moment = useJobMoment();
  return (job: FwaiJobSummary) => ({
    status: jobStateText(job, m, !online),
    time:
      job.state === "waiting_for_user"
        ? jobWaited(job.waitingSince ?? job.stateSince, now, m)
        : job.state === "running"
          ? jobAgo(job.lastActiveAt, now, m)
          : moment(job.lastActiveAt, now),
    waitsFor: job.state === "waiting_for_user" ? jobReasonText(job, m) : null,
  });
}

/** A tree under a row, joined the way the Agents sheet joins an agent's own. */
export interface TreeNode {
  readonly key: string;
  readonly active?: boolean;
  /** Drawn at level 0; the tree gives it its place. */
  readonly row: ReactElement<Partial<Pick<TreeRowProps, "level" | "branch" | "stem">>>;
  readonly children?: ReadonlyArray<TreeNode>;
}
export function Tree(props: {
  readonly node: TreeNode;
  readonly level?: number;
  readonly branch?: TreeRowProps["branch"];
}) {
  const { node, level = 0, branch = null } = props;
  const children = node.children ?? [];
  return (
    <>
      {cloneElement(node.row, {
        level,
        branch,
        stem:
          children.length === 0
            ? null
            : { active: children.some((child) => child.active === true) },
      })}
      {children.map((child, index) => {
        const next = children[index + 1];
        return (
          <TreeBranch
            key={child.key}
            level={level + 1}
            continues={next !== undefined}
            active={next?.active ?? false}
          >
            <Tree
              node={child}
              level={level + 1}
              branch={{ last: next === undefined, active: child.active ?? false }}
            />
          </TreeBranch>
        );
      })}
    </>
  );
}

/** `More`, and `Less` once all is listed; how many more is for those who cannot see. */
export const moreLabel = (whole: boolean, rest: string, m: M) => {
  const label = m(whole ? JOB_COPY.less : JOB_COPY.more);
  return whole ? { label } : { label, accessibilityLabel: `${label}, ${rest}` };
};

export function MoreRow(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly up?: boolean;
  readonly inset?: number;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityState={{ busy: props.busy === true, disabled: props.disabled === true }}
      disabled={props.disabled}
      onPress={props.onPress}
      className="min-h-11 flex-row items-center gap-2.5 py-2 pr-4 android:min-h-12"
      style={({ pressed }) => ({
        opacity: pressed || props.disabled === true ? 0.6 : 1,
        paddingLeft: props.inset ?? 16,
      })}
    >
      <SymbolView
        name={props.up === true ? "chevron.up" : "chevron.down"}
        size={14}
        tintColorClassName="accent-foreground-muted"
        type="monochrome"
      />
      <Text className="min-w-0 flex-1 text-sm text-foreground-muted">{props.label}</Text>
    </Pressable>
  );
}

export interface JobRowActions {
  readonly now: number;
  readonly online: boolean;
  readonly open: (job: FwaiJobSummary) => void;
  readonly detail: (job: FwaiJobSummary) => void;
  readonly menu: (job: FwaiJobSummary) => ReadonlyArray<JobMenuItem>;
}

/** What `Menu` puts on the row it wraps to tell a long press from a tap. */
interface MenuTriggerProps {
  readonly onLongPress?: () => void;
  readonly onTouchStart?: (event: GestureResponderEvent) => void;
}

/** A row that opens on a tap; its long press belongs to the `Menu` around it. */
function PressableTreeRow(
  props: TreeRowProps &
    MenuTriggerProps & {
      readonly onPress: () => void;
      readonly actions: ReadonlyArray<JobMenuItem>;
    },
) {
  const { onLongPress, onTouchStart, actions, ...row } = props;
  return (
    <RowPressable
      accessible
      accessibilityRole="link"
      accessibilityLabel={row.accessibilityLabel}
      accessibilityHint={row.accessibilityHint}
      // A screen reader has no long press to find the menu with.
      accessibilityActions={[
        { name: "activate" },
        ...actions.map(({ id, title }) => ({ name: id, label: title })),
      ]}
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === "activate") row.onPress();
        else actions.find(({ id }) => id === nativeEvent.actionName)?.run();
      }}
      onPress={row.onPress}
      onLongPress={onLongPress}
      onTouchStart={onTouchStart}
      className="active:opacity-70"
    >
      <TreeRowBody
        {...row}
        controls={
          <TreeRowControls>
            <TreeRowDisclosure disclosure={row.disclosure} />
          </TreeRowControls>
        }
      />
    </RowPressable>
  );
}

function JobTreeRow(
  props: Pick<TreeRowProps, "level" | "branch" | "stem"> & {
    readonly job: FwaiJobSummary;
    /** Waits for the user: a tap shows the job in full, where they can deal with it. */
    readonly details: boolean;
    readonly actions: JobRowActions;
    readonly chain: {
      readonly others: number;
      readonly open: boolean;
      readonly onToggle: () => void;
    } | null;
  },
) {
  const { job, details, chain, level, branch, stem } = props;
  const { now, online, open, detail, menu } = props.actions;
  const gt = useGT();
  const m = useMessages();
  const words = useJobWords(now, online)(job);
  const project = job.owner?.projectName;
  const tone = jobDotTone(job, online);
  const items: ReadonlyArray<JobMenuItem> = [
    { id: "detail", title: m(JOB_COPY.showDetails), run: () => detail(job) },
    // Stop is in the details, where it shows what it stops.
    ...menu(job).filter(({ id }) => id !== "stop"),
  ];
  const usable = online ? items : items.slice(0, 1);
  const row = (
    <Menu
      shouldOpenOnLongPress
      title={job.name}
      actions={items.map(({ id, title, destructive }) => ({
        id,
        title,
        attributes: { destructive: destructive === true, disabled: !online && id !== "detail" },
      }))}
      onPressAction={({ nativeEvent }) => usable.find(({ id }) => id === nativeEvent.event)?.run()}
    >
      <PressableTreeRow
        level={level}
        branch={branch}
        stem={stem}
        leading={<JobDot tone={tone} />}
        title={job.name}
        titleLines={1}
        meta={<JobMeta tone={tone} status={words.status} notes={[words.time]} project={project} />}
        footer={
          words.waitsFor === null ? null : (
            <Text textRole="label" numberOfLines={3} className="text-foreground-muted">
              {words.waitsFor}
            </Text>
          )
        }
        disclosure={chain === null ? "chevron.right" : chain.open ? "chevron.up" : "chevron.down"}
        onPress={() => (details ? detail(job) : open(job))}
        actions={usable}
        accessibilityLabel={[job.name, words.status, words.time, project, words.waitsFor]
          .filter((text) => text != null)
          .join(", ")}
        accessibilityHint={details ? gt`Opens job details` : gt`Opens its conversation`}
      />
    </Menu>
  );
  if (chain === null) return row;
  return (
    <View>
      {row}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={m(jobText.moreOnChain(chain.others))}
        accessibilityState={{ expanded: chain.open }}
        onPress={chain.onToggle}
        className="absolute top-0 right-0 bottom-0 w-12"
      />
    </View>
  );
}

export type ChainView = "short" | "whole";

/** A job, or a chain as the job that needs attention most with the others under it once opened. */
export function JobRow(props: {
  readonly row: FwaiJobRow;
  readonly actions: JobRowActions;
  readonly chainView: ChainView | null;
  readonly onChainView: (view: ChainView | null) => void;
}) {
  const { row, actions, chainView, onChainView } = props;
  const m = useMessages();
  const others = (row.chain ?? []).filter((job) => job.id !== row.top.id);
  const short = shortChain(row);
  const shown = chainView === null ? [] : chainView === "whole" ? others : short.jobs;
  const nodeOf = (job: FwaiJobSummary, top: boolean): TreeNode => ({
    key: job.id,
    active: job.state === "running" && actions.online,
    ...(top ? { children: shown.map((other) => nodeOf(other, false)) } : {}),
    row: (
      <JobTreeRow
        level={0}
        job={job}
        details={row.top.state === "waiting_for_user"}
        actions={actions}
        chain={
          top && others.length > 0
            ? {
                others: others.length,
                open: chainView !== null,
                onToggle: () => onChainView(chainView === null ? "short" : null),
              }
            : null
        }
      />
    ),
  });
  return (
    <>
      <Tree node={nodeOf(row.top, true)} />
      {chainView !== null && short.rest > 0 ? (
        <MoreRow
          inset={TREE_TEXT_INSET + 20}
          up={chainView === "whole"}
          {...moreLabel(chainView === "whole", m(jobText.moreOnChain(short.rest)), m)}
          onPress={() => onChainView(chainView === "whole" ? "short" : "whole")}
        />
      ) : null}
    </>
  );
}
