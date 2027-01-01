// fwai: all of fwai Bot's jobs, opened from its window: its schedules, then Today, Waiting for you,
// Past week and Older, as the Agents sheet shows agents.
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EXAMPLE_JOB } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import {
  JOB_COPY,
  JOB_GROUP_LABELS,
  jobCountText,
  jobFilterLabel,
  jobText,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  ENDED_JOB_FILTERS,
  filterCount,
  type FwaiJobFilter,
  jobFilterPages,
  jobWeekStart,
  OPEN_JOB_FILTERS,
} from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { useNowMinuteMs } from "../../lib/clock";
import { cn } from "../../lib/cn";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentPresentation } from "../../state/presentation";
import { BotScheduleRow, useBotSchedules } from "./BotSchedules";
import { tourSpot, useTourRoom, useTourStep } from "../guides/tourSpots";
import { botJobs, useExampleJobs, useJobsOnline, useKnownJobs } from "./botJobsState";
import {
  holdsPlace,
  JOB_LIST_VIEW,
  jobListItems,
  type JobListEdge,
  type JobListItem,
  type JobListSection,
} from "./jobListItems";
import { JobRow, moreLabel, MoreRow, type ChainView, type JobRowActions } from "./JobRow";
import { JobsSheetFrame } from "./JobsSheetFrame";
import { useJobMenu, useOpenJob } from "./useJobActions";

export function BotJobsSheet({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Opened from the notice over the composer: starts at what waits for the user. */
  readonly focus?: "waiting";
}>) {
  const { environmentId, threadId, focus } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const underTour = useTourRoom();
  const now = useNowMinuteMs();
  const online = useJobsOnline(environmentId);
  const environmentLabel =
    useEnvironmentPresentation(environmentId).presentation?.entry.target.label ?? "";
  const [view, setView] = useState(JOB_LIST_VIEW);
  const [chains, setChains] = useState<ReadonlyMap<string, ChainView>>(new Map());
  const schedules = useBotSchedules(environmentId, threadId);
  const example = useExampleJobs(environmentId) !== null;
  const tourStep = useTourStep();
  const { filter } = view;
  const ended = filter === null ? null : jobFilterPages(filter);
  const list = useKnownJobs({
    environmentId,
    state: ended,
    since: filter === null ? jobWeekStart(now) : null,
    // Every job that has not ended is in the list already.
    pages: (filter === null ? view.folded.has("older") : ended === null) ? 0 : view.pages,
  });
  const { openJob, openDetail } = useOpenJob(environmentId);
  const menu = useJobMenu(environmentId);
  const actions: JobRowActions = { now, online, open: openJob, detail: openDetail, menu };

  const items = list === null ? [] : jobListItems({ schedules, list, view, now });
  const listRef = useRef<LegendListRef>(null);
  const shownRef = useRef<ReadonlyMap<string, JobListItem>>(new Map());
  // Attached after the list has read what was shown before.
  const keepShown = (node: unknown) => {
    if (node !== null) shownRef.current = new Map(items.map((item) => [item.key, item]));
  };

  const toTourJob = useEffectEvent(() => {
    const index = items.findIndex(({ key }) => key === `job:${EXAMPLE_JOB}`);
    if (index >= 0) void listRef.current?.scrollToIndex({ index, viewPosition: 0.3 });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the tour asks for this job to be pressed, which large text may have pushed out of the list
  useEffect(() => {
    if (tourStep === "job") toTourJob();
  }, [tourStep]);

  const pick = (next: FwaiJobFilter | null) => setView({ ...JOB_LIST_VIEW, filter: next });
  const flip = (which: "whole" | "folded", section: JobListSection) =>
    setView((was) => {
      const next = new Set(was[which]);
      if (!next.delete(section)) next.add(section);
      return { ...was, [which]: next };
    });

  const total = list === null ? 0 : list.counts.total;
  const countOf = (one: FwaiJobFilter) => (list === null ? 0 : filterCount(list, one));
  // What ran before the connection was lost may have ended.
  const summary = (["running", "waiting_for_user"] as const)
    .filter((state) => countOf(state) > 0 && (online || state !== "running"))
    .map((state) => jobCountText(state, countOf(state), m))
    .join(" · ");
  const filterMenu: AppBarMenu | null =
    total === 0 || example
      ? null
      : {
          title:
            filter === null ? m(JOB_COPY.filter) : m(jobText.filterBy(m(jobFilterLabel(filter)))),
          status: m(JOB_COPY.filter),
          icon:
            filter === null
              ? "line.3.horizontal.decrease.circle"
              : "line.3.horizontal.decrease.circle.fill",
          items: [
            {
              id: "all",
              title: m(JOB_COPY.filterAll),
              selected: filter === null,
              onPress: () => pick(null),
            },
            ...[...OPEN_JOB_FILTERS, ...ENDED_JOB_FILTERS].map((one) => ({
              id: one,
              title: `${m(jobFilterLabel(one))} ${countOf(one)}`,
              selected: filter === one,
              onPress: () => pick(one),
            })),
          ],
        };

  const sectionTitle = (section: JobListSection): string => {
    switch (section) {
      case "schedules":
        return m(JOB_COPY.schedules);
      case "filtered":
        return filter === null ? "" : m(jobFilterLabel(filter));
      case "none":
        return m(JOB_COPY.jobs);
      default:
        return m(JOB_GROUP_LABELS[section]);
    }
  };
  const restText = (rest: number, unfinished: number) =>
    unfinished > 0 ? gt`${{ rest }} more (${{ unfinished }} open)` : m(jobText.more(rest));

  const renderItem = ({ item }: { readonly item: JobListItem }) => {
    switch (item.type) {
      case "title":
        return (
          <SectionTitle
            title={sectionTitle(item.section)}
            count={item.count}
            unfinished={item.unfinished}
            open={item.open}
            onFold={() => flip("folded", item.section)}
            onClear={item.section === "filtered" ? () => pick(null) : null}
          />
        );
      case "schedule":
        return (
          <CardPiece edge={item} section={sectionOf(item)}>
            <BotScheduleRow
              // Rows are recycled: another task must not be busy with what this one does.
              key={item.key}
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              task={item.task}
              now={now}
              online={online}
            />
          </CardPiece>
        );
      case "job":
        return (
          <CardPiece edge={item} section={sectionOf(item)}>
            {item.row.top.id === EXAMPLE_JOB ? (
              <View
                ref={tourSpot("job")}
                collapsable={false}
                pointerEvents="none"
                className="absolute inset-0"
              />
            ) : null}
            <JobRow
              row={item.row}
              actions={actions}
              chainView={chains.get(item.key) ?? null}
              onChainView={(next) =>
                setChains((was) => {
                  const after = new Map(was);
                  if (next === null) after.delete(item.key);
                  else after.set(item.key, next);
                  return after;
                })
              }
            />
          </CardPiece>
        );
      case "more":
        return (
          <CardPiece edge={item} section={sectionOf(item)}>
            <MoreRow
              up={item.does === "less"}
              busy={item.does === "page" && list?.loading === true}
              disabled={item.does === "page" && (list?.loading === true || !online)}
              {...(item.does === "page"
                ? { label: m(list?.failed == null ? JOB_COPY.loadMore : JOB_COPY.loadFailed) }
                : moreLabel(item.does === "less", restText(item.rest, item.unfinished), m))}
              onPress={() => {
                if (item.does !== "page") flip("whole", item.section);
                else if (list?.failed != null) {
                  botJobs.retryOlder(appAtomRegistry, environmentId, list.failed, ended);
                } else setView((was) => ({ ...was, pages: was.pages + 1 }));
              }}
            />
          </CardPiece>
        );
    }
  };

  const waitingAt =
    focus === "waiting"
      ? items.findIndex((item) => item.type === "title" && item.section === "waiting")
      : -1;
  return (
    <JobsSheetFrame
      title={m(JOB_COPY.workbench)}
      subtitle={
        example
          ? gt({ context: "label on made-up data" })`Example`
          : list === null || total === 0
            ? undefined
            : filter !== null
              ? m(jobText.filtered(m(jobFilterLabel(filter)), countOf(filter)))
              : summary || m(jobText.total(total))
      }
      menu={filterMenu}
      spot="workbench"
      onClose={() => navigation.goBack()}
    >
      {list === null ? (
        <ScrollView className="flex-1" contentInsetAdjustmentBehavior="automatic">
          {online ? (
            <Text className="px-5 pt-6 text-center text-sm text-foreground-muted">
              <T>Loading jobs…</T>
            </Text>
          ) : (
            <View className="px-5 pt-2">
              <JobsOfflineNotice environmentLabel={environmentLabel} />
            </View>
          )}
        </ScrollView>
      ) : (
        // Another filter is another list, which starts at its top.
        <View key={filter} ref={keepShown} className="flex-1">
          {/* oxlint-disable-next-line t3code/require-registered-list-scroll -- Sheet content; sheets sit outside workspace columns and keep their own header handling. */}
          <LegendList
            ref={listRef}
            data={items}
            extraData={[now, online, chains, list.loading, list.failed]}
            keyExtractor={(item) => item.key}
            getItemType={(item) => item.type}
            renderItem={renderItem}
            estimatedItemSize={60}
            recycleItems
            initialScrollIndex={waitingAt > 0 ? waitingAt : undefined}
            maintainVisibleContentPosition={{
              data: true,
              size: true,
              // At the top, what comes in above, such as the schedules, is to be seen.
              shouldRestorePosition: (item) =>
                listRef.current?.getState().isAtStart !== true &&
                holdsPlace(item, shownRef.current),
            }}
            nestedScrollEnabled
            style={StyleSheet.absoluteFill}
            contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
            contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 + underTour }}
            ListHeaderComponent={
              online ? null : (
                <View className="px-5 pt-2">
                  <JobsOfflineNotice environmentLabel={environmentLabel} />
                </View>
              )
            }
          />
        </View>
      )}
    </JobsSheetFrame>
  );
}

export function JobsOfflineNotice(props: { readonly environmentLabel: string }) {
  const m = useMessages();
  return <Notice icon="wifi.slash" message={m(jobText.offline(props.environmentLabel))} />;
}

/** One row's part of a rounded card, so a long card can be drawn row by row. */
function CardPiece(props: {
  readonly edge: JobListEdge;
  readonly section: JobListSection | null;
  readonly children: ReactNode;
}) {
  const { first, last } = props.edge;
  const radius = Platform.OS === "android" ? MOBILE_SHAPE.group.android : MOBILE_SHAPE.group.ios;
  return (
    <View
      className="mx-5 overflow-hidden border-continuous bg-grouped-card"
      style={{
        borderTopLeftRadius: first ? radius : 0,
        borderTopRightRadius: first ? radius : 0,
        borderBottomLeftRadius: last ? radius : 0,
        borderBottomRightRadius: last ? radius : 0,
      }}
    >
      {/* Not a border: UIKit bends one into the rounded corners of the last row. */}
      {first ? null : <View className="bg-border" style={{ height: StyleSheet.hairlineWidth }} />}
      {props.children}
      <TourGlow section={props.section} />
    </View>
  );
}

const sectionOf = (item: JobListItem): JobListSection | null =>
  item.type === "title" || item.type === "more"
    ? item.section
    : item.type === "schedule"
      ? "schedules"
      : (item.place.split(":", 1)[0] as JobListSection);

const GLOWS: ReadonlyArray<JobListSection | null> = ["schedules", "today", "waiting"];
/** The tour's word on the workbench lights up its groups one after the other, once. */
function TourGlow({ section }: { readonly section: JobListSection | null }) {
  const at = GLOWS.indexOf(section);
  const reducedMotion = useReducedMotion();
  return useTourStep() === "workbench" && at >= 0 && !reducedMotion ? <Glow at={at} /> : null;
}
function Glow({ at }: { readonly at: number }) {
  const light = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- plays once on the UI thread
  useEffect(() => {
    light.set(
      withDelay(
        700 + at * 900,
        withSequence(
          withTiming(0.14, { duration: 350 }),
          withDelay(200, withTiming(0, { duration: 350 })),
        ),
      ),
    );
  }, [at, light]);
  const style = useAnimatedStyle(() => ({ opacity: light.get() }));
  return (
    <Animated.View pointerEvents="none" className="absolute inset-0 bg-primary" style={style} />
  );
}

function SectionTitle(props: {
  readonly title: string;
  readonly count: number | null;
  readonly unfinished: number;
  readonly open: boolean | null;
  readonly onFold: () => void;
  readonly onClear: (() => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const { title, count, open } = props;
  const rowClass = "mx-5 flex-row items-center justify-between gap-3 px-2 pt-4 pb-2 android:px-4";
  if (open === null) {
    return (
      <View className={rowClass}>
        <Text
          accessibilityRole="header"
          textRole="footnote"
          className="shrink font-t3-medium text-foreground-muted"
        >
          {count === null ? title : `${title} · ${count}`}
        </Text>
        {props.onClear === null ? null : (
          <Button
            size="compact"
            tone="text"
            label={m(JOB_COPY.filterClear)}
            onPress={props.onClear}
          />
        )}
      </View>
    );
  }
  const total = count ?? 0;
  const side =
    props.unfinished > 0 ? gt`${{ total }} (${{ unfinished: props.unfinished }} open)` : `${total}`;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${side}`}
      accessibilityState={{ expanded: open }}
      hitSlop={{ top: 4, bottom: 4 }}
      onPress={props.onFold}
      className={cn(rowClass, "active:opacity-60")}
    >
      <Text textRole="footnote" className="shrink font-t3-medium text-foreground-muted">
        {title}
      </Text>
      <View className="flex-row items-center gap-2">
        <Text className="shrink-0 text-xs tabular-nums text-foreground-muted">{side}</Text>
        <SymbolView
          name="chevron.down"
          size={12}
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
          style={{ transform: [{ rotate: open ? "0deg" : "-90deg" }] }}
        />
      </View>
    </Pressable>
  );
}
