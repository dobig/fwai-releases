// fwai: over the composer of fwai Bot's window: what waits for the user, only while something does.
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { JOB_GROUP_LABELS } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { jobGroups } from "@t3tools/client-runtime/fwai/bot-jobs/jobList";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { Keyboard, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { botJobs, useIsBotJobsWindow } from "./botJobsState";
import { useOpenJob } from "./useJobActions";

export function BotJobsBar(props: { readonly threadRef: ScopedThreadRef | null }) {
  const isWindow = useIsBotJobsWindow(props.threadRef);
  return isWindow && props.threadRef !== null ? <WaitingBar {...props.threadRef} /> : null;
}

function WaitingBar({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { openDetail } = useOpenJob(environmentId);
  const list = useAtomValue(botJobs.listAtom(environmentId));
  // Only the days of the other groups depend on the clock.
  const waiting =
    jobGroups(list?.jobs.values() ?? [], 0).find(({ key }) => key === "waiting")?.rows ?? [];
  const first = waiting[0]?.top;
  if (first === undefined) return null;
  const count = waiting.length;
  const label = m(JOB_GROUP_LABELS.waiting);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={count === 1 ? `${label}, ${first.name}` : `${label}, ${count}`}
      accessibilityHint={count === 1 ? gt`Opens the job` : gt`Opens the workbench`}
      hitSlop={{ top: 6, bottom: 6 }}
      onPress={() => {
        Keyboard.dismiss();
        if (count === 1) openDetail(first);
        else navigation.navigate("BotJobs", { environmentId, threadId, focus: "waiting" });
      }}
      className="flex-row items-center gap-2 bg-thread-canvas px-4 py-2 active:opacity-70"
    >
      <SymbolView name="checklist" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="shrink-0 text-xs text-foreground-muted">
        {count === 1 ? label : `${label} ${count}`}
      </Text>
      <View className="min-w-0 shrink flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1">
        <View className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning-foreground" />
        <Text className="shrink text-xs text-foreground" numberOfLines={1}>
          {first.name}
        </Text>
      </View>
    </Pressable>
  );
}
