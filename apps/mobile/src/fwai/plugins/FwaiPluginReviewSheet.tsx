// fwai: the phone's review of a plugin revision an agent submitted. It reads the waiting revision
// when it opens and approves exactly that one (`expectedRevision`), with `reviewedTools` only when
// it showed the tools and `expectedKvSeq` only when the owner chose to delete data. When the
// revision or its stored data moved on, it reads the review again and says so instead of approving.
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  FWAI_PLUGIN_CSP_LABELS,
  FWAI_PLUGIN_PERMISSION_LABELS,
  FWAI_PLUGIN_REVIEW_COPY as COPY,
  fwaiPluginApprovePendingInput,
  fwaiPluginRemovedPermissionsText,
  fwaiPluginReview,
  fwaiPluginReviewTitle,
  isFwaiPluginReviewOutdated,
} from "@t3tools/client-runtime/fwai/plugins/review";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentId,
  type FwaiPluginIncompatibleKvAction,
  type FwaiPluginInspection,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { Notice } from "../../components/ui/Notice";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAdaptiveWorkspaceLayout } from "../../features/layout/AdaptiveWorkspaceLayout";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useAtomCommand } from "../../state/use-atom-command";
import { FwaiPluginBadge, FwaiPluginToolList } from "./FwaiPluginToolList";
import { fwaiLivePluginsAtom, fwaiPlugins } from "./pluginState";

export type FwaiPluginReviewParams = {
  readonly environmentId: string;
  readonly pluginId: string;
};

const QUIET = { reportFailure: false } as const;

/** The server's own words for a failure; they stay English, like other server-authored errors. */
function failureText(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.trim() !== "" ? error.message : String(error);
}

function Section(props: { readonly title: string; readonly children: ReactNode }) {
  return (
    <View className="gap-2">
      <Text className="px-1 font-t3-bold text-sm text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

function Warning(props: { readonly children: string }) {
  return (
    <View className="flex-row items-start gap-2 rounded-2xl border border-warning-border bg-warning px-3 py-2.5">
      <View className="pt-0.5">
        <SymbolView
          name="exclamationmark.triangle"
          size={14}
          tintColorClassName="accent-warning-foreground"
        />
      </View>
      <Text selectable className="min-w-0 flex-1 font-sans text-xs leading-[18px] text-foreground">
        {props.children}
      </Text>
    </View>
  );
}

const MUTED = "px-1 font-sans text-xs leading-[18px] text-foreground-muted";
const MONO_BLOCK = "rounded-2xl border border-border bg-card p-3";

function ReviewContent(props: {
  readonly inspection: FwaiPluginInspection;
  readonly kvAction: FwaiPluginIncompatibleKvAction;
  readonly onKvAction: (action: FwaiPluginIncompatibleKvAction) => void;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const review = fwaiPluginReview(props.inspection);
  const toolsShown = review.tools.length > 0;
  return (
    <View className="gap-6">
      <View className="gap-1 px-1">
        <Text selectable className="font-t3-bold text-xl text-foreground">
          {fwaiPluginReviewTitle(review, m)}
        </Text>
        {review.description !== null ? (
          <Text selectable className="font-sans text-sm text-foreground-muted">
            {review.description}
          </Text>
        ) : null}
      </View>

      <Section title={m(COPY.permissions)}>
        {review.permissions.length === 0 ? (
          <Text className={MUTED}>{m(COPY.noPermissions)}</Text>
        ) : (
          <View className="gap-1.5 px-1">
            {review.permissions.map(({ permission, added }) => (
              <View key={permission} className="flex-row items-start gap-2">
                <Text selectable className="min-w-0 shrink font-sans text-sm text-foreground">
                  {m(FWAI_PLUGIN_PERMISSION_LABELS[permission])}
                </Text>
                {added ? <FwaiPluginBadge label={m(COPY.newPermission)} /> : null}
              </View>
            ))}
          </View>
        )}
        {review.removedPermissions.length > 0 ? (
          <Text className={MUTED}>{fwaiPluginRemovedPermissionsText(review, m)}</Text>
        ) : null}
        {review.readsThreads ? <Warning>{m(COPY.readsThreads)}</Warning> : null}
        {review.usesModel ? <Warning>{m(COPY.usesModel)}</Warning> : null}
        {review.readsThreads && review.usesModel ? (
          <Warning>{m(COPY.sendsThreadsToModel)}</Warning>
        ) : null}
      </Section>

      {toolsShown || review.removedTools.length > 0 ? (
        <Section title={m(COPY.tools)}>
          {toolsShown ? <Text className={MUTED}>{m(COPY.toolsRunWithoutAsking)}</Text> : null}
          {review.toolsCodeChanged ? <Warning>{m(COPY.toolsCodeChanged)}</Warning> : null}
          {toolsShown ? <FwaiPluginToolList tools={review.tools} marks={review.toolMarks} /> : null}
          {review.removedTools.length > 0 ? (
            <Text selectable className={MUTED}>
              {m(COPY.removedTools(review.removedTools.join(", ")))}
            </Text>
          ) : null}
        </Section>
      ) : null}

      <Section title={m(COPY.network)}>
        {review.cspDomains.length === 0 && review.toolDomains.length === 0 ? (
          <Text className={MUTED}>{m(COPY.noDomains)}</Text>
        ) : (
          <View className="gap-2 px-1">
            {review.cspDomains.map(({ kind, list }) => (
              <View key={kind} className="gap-0.5">
                <Text className="font-sans text-xs text-foreground-muted">
                  {m(FWAI_PLUGIN_CSP_LABELS[kind])}
                </Text>
                <Text selectable className="font-mono text-xs text-foreground">
                  {list.join(" ")}
                </Text>
              </View>
            ))}
            {review.toolDomains.length > 0 ? (
              <View className="gap-0.5">
                <Text className="font-sans text-xs text-foreground-muted">
                  {m(COPY.toolDomains)}
                </Text>
                {review.toolDomains.map(({ domain, added }) => (
                  <View key={domain} className="flex-row flex-wrap items-center gap-2">
                    <Text selectable className="font-mono text-xs text-foreground">
                      {domain}
                    </Text>
                    {added ? <FwaiPluginBadge label={m(COPY.newDomain)} /> : null}
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        )}
        {review.removedToolDomains.length > 0 ? (
          <Text selectable className={MUTED}>
            {m(COPY.removedToolDomains(review.removedToolDomains.join(" ")))}
          </Text>
        ) : null}
        {review.toolsSendStoredData ? <Warning>{m(COPY.toolsSendStoredData)}</Warning> : null}
      </Section>

      {review.agentGuide !== null ? (
        <Section title={m(COPY.agentGuide)}>
          {review.agentGuide._tag === "diff" ? (
            <>
              <Text className={MUTED}>{m(COPY.agentGuideBefore)}</Text>
              <View className={MONO_BLOCK}>
                <Text selectable className="font-mono text-xs text-foreground-muted">
                  {review.agentGuide.before}
                </Text>
              </View>
              <Text className={MUTED}>{m(COPY.agentGuideAfter)}</Text>
              <View className={MONO_BLOCK}>
                <Text selectable className="font-mono text-xs text-foreground">
                  {review.agentGuide.after}
                </Text>
              </View>
            </>
          ) : (
            <View className={MONO_BLOCK}>
              <Text selectable className="font-mono text-xs text-foreground">
                {review.agentGuide.text}
              </Text>
            </View>
          )}
        </Section>
      ) : null}

      {review.storedKeys !== null ? (
        <Section title={m(COPY.storedKeys)}>
          <View className="gap-0.5 px-1">
            {review.storedKeys.added.map((key) => (
              <Text key={`+${key}`} selectable className="font-mono text-xs text-foreground">
                + {key}
              </Text>
            ))}
            {review.storedKeys.removed.map((key) => (
              <Text key={`-${key}`} selectable className="font-mono text-xs text-foreground">
                − {key}
              </Text>
            ))}
            {review.storedKeys.changed.map((key) => (
              <Text key={`~${key}`} selectable className="font-mono text-xs text-foreground">
                ~ {key}
              </Text>
            ))}
          </View>
        </Section>
      ) : null}

      {review.incompatibleData !== null ? (
        <Section title={m(COPY.incompatibleData)}>
          <Text selectable className="px-1 font-mono text-xs text-foreground">
            {review.incompatibleData.keys.join(", ")}
          </Text>
          <ListSection>
            <ListChoiceRow
              label={m(COPY.keepData)}
              selected={props.kvAction === "keep"}
              disabled={props.disabled}
              onPress={() => props.onKvAction("keep")}
            />
            <ListChoiceRow
              label={m(COPY.deleteData)}
              selected={props.kvAction === "delete_incompatible"}
              separated
              disabled={props.disabled || !review.incompatibleData.canDelete}
              onPress={() => props.onKvAction("delete_incompatible")}
            />
          </ListSection>
        </Section>
      ) : null}
    </View>
  );
}

export function FwaiPluginReviewSheet({ route }: StaticScreenProps<FwaiPluginReviewParams>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { layout } = useAdaptiveWorkspaceLayout();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const { pluginId } = route.params;
  const plugins = useAtomValue(fwaiLivePluginsAtom(environmentId));
  const canManage = useAtomValue(fwaiPlugins.approvePendingRevision.permissionAtom(environmentId));
  const inspectPending = useAtomCommand(fwaiPlugins.inspectPendingRevision, QUIET);
  const approvePending = useAtomCommand(fwaiPlugins.approvePendingRevision, QUIET);
  const [inspection, setInspection] = useState<FwaiPluginInspection | null>(null);
  const [kvAction, setKvAction] = useState<FwaiPluginIncompatibleKvAction>("keep");
  const [approving, setApproving] = useState(false);
  const [changed, setChanged] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const entry = plugins?.find((plugin) => plugin.id === pluginId);
  // Null until the environment answers, and again while it is offline: nothing to act on then.
  const waiting = entry?.pendingRevision ?? null;
  // Approved, discarded or uninstalled elsewhere.
  const gone = plugins !== null && waiting === null;
  const stale = inspection !== null && waiting !== null && inspection.contentRevision !== waiting;
  const reading =
    canManage && waiting !== null && failure === null && (inspection === null || stale);
  // Only the latest read may land, so a slow answer never brings back an older revision.
  const latestRead = useRef(0);

  const read = async (afterChange: boolean) => {
    latestRead.current += 1;
    const ticket = latestRead.current;
    const result = await inspectPending({ environmentId, input: { pluginId } });
    if (ticket !== latestRead.current) return;
    if (result._tag !== "Success") {
      setFailure(failureText(result));
      return;
    }
    setFailure(null);
    setKvAction("keep");
    setChanged(afterChange);
    setInspection(result.value);
  };

  const readWhenWaitingChanges = useEffectEvent((next: string | null, permitted: boolean) => {
    if (next === null || !permitted) return;
    if (inspection !== null && inspection.contentRevision === next) return;
    void read(inspection !== null);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync, react/set-state-in-effect -- reads the waiting revision from the environment when the sheet opens and when the subscription pushes a newer one; state changes only after the answer
  useEffect(() => readWhenWaitingChanges(waiting, canManage), [waiting, canManage]);

  const approve = async () => {
    if (inspection === null || approving) return;
    setApproving(true);
    setFailure(null);
    const result = await approvePending({
      environmentId,
      input: fwaiPluginApprovePendingInput(pluginId, inspection, kvAction),
    });
    if (result._tag === "Success") {
      setApproving(false);
      navigation.goBack();
      return;
    }
    // A newer revision or changed data: show it again and wait for the owner.
    if (
      !isAtomCommandInterrupted(result) &&
      isFwaiPluginReviewOutdated(squashAtomCommandFailure(result))
    ) {
      await read(true);
    } else {
      setFailure(failureText(result));
    }
    setApproving(false);
  };

  const review = inspection === null ? null : fwaiPluginReview(inspection);
  const busy = reading || approving;

  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={review?.name ?? entry?.pendingManifest?.name ?? pluginId}
        onCancel={() => navigation.goBack()}
        dismissDisabled={approving}
      />
      <ScreenContent insetHorizontal={layout.usesSplitView}>
        <NativeScrollView
          className="flex-1 bg-sheet"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-5 px-4 pt-3 pb-6"
        >
          {changed ? <Notice icon="arrow.clockwise" message={m(COPY.contentChanged)} /> : null}
          {gone ? (
            <Text className="px-1 text-sm text-foreground-muted">
              {gt`Nothing from this plugin waits for review.`}
            </Text>
          ) : inspection === null ? (
            reading ? (
              <View className="items-center py-10">
                <AppActivityIndicator colorClassName="accent-foreground-muted" />
              </View>
            ) : null
          ) : (
            <ReviewContent
              inspection={inspection}
              kvAction={kvAction}
              onKvAction={setKvAction}
              disabled={busy}
            />
          )}
          {failure === null ? null : (
            <Text
              accessibilityRole="alert"
              selectable
              className="px-1 text-sm text-danger-foreground"
            >
              {failure}
            </Text>
          )}
        </NativeScrollView>
        <View
          className="flex-row gap-3 border-t border-border-subtle px-4 pt-3"
          style={{ paddingBottom: Math.max(insets.bottom, 16) + 4 }}
        >
          <View className="flex-1">
            <Button
              fullWidth
              label={m(COPY.cancel)}
              disabled={approving}
              onPress={() => navigation.goBack()}
            />
          </View>
          {canManage && !gone ? (
            <View className="flex-1">
              <Button
                fullWidth
                tone="primary"
                label={review?.update === true ? m(COPY.approveUpdate) : m(COPY.install)}
                loading={approving}
                disabled={review === null || reading || stale || waiting === null}
                onPress={() => void approve()}
              />
            </View>
          ) : null}
        </View>
      </ScreenContent>
    </View>
  );
}
