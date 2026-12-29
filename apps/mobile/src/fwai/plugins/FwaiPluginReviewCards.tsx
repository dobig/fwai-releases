// fwai: above a thread's composer, a card for each plugin this thread's agent submitted that still
// waits for the owner with that revision; Review opens the review sheet. Approving, discarding or a
// newer revision ends the match and the card goes. A session that cannot approve sees no button.
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type {
  EnvironmentId,
  FwaiPluginSummary,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FwaiDecisionCard } from "../decisionCard/FwaiDecisionCard";
import { fwaiPluginSymbol } from "./fwaiPluginIcons";
import { fwaiThreadPluginReviewCardsAtom } from "./pluginManagementState";
import { fwaiPlugins } from "./pluginState";

export function FwaiPluginReviewCards(props: { readonly threadRef: ScopedThreadRef | null }) {
  if (props.threadRef === null) return null;
  return (
    <Cards environmentId={props.threadRef.environmentId} threadId={props.threadRef.threadId} />
  );
}

function Cards(props: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }) {
  const plugins = useAtomValue(
    fwaiThreadPluginReviewCardsAtom(props.environmentId, props.threadId),
  );
  const canReview = useAtomValue(
    fwaiPlugins.approvePendingRevision.permissionAtom(props.environmentId),
  );
  if (plugins.length === 0) return null;
  return (
    <View className="gap-2 px-3.5 pb-2">
      {plugins.map((plugin) => (
        <Card
          key={plugin.id}
          environmentId={props.environmentId}
          plugin={plugin}
          canReview={canReview}
        />
      ))}
    </View>
  );
}

function Card(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: FwaiPluginSummary;
  readonly canReview: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { plugin } = props;
  const manifest = plugin.pendingManifest ?? plugin.manifest;
  const name = manifest?.name ?? plugin.id;
  return (
    <FwaiDecisionCard>
      <View className="flex-row items-center gap-2.5">
        <SymbolView
          name={fwaiPluginSymbol(manifest?.icon)}
          size={20}
          tintColorClassName="accent-warning-foreground"
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="font-t3-bold text-base text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text className="font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {plugin.activeRevision === null || plugin.pendingManifest === null
              ? gt`Waiting for review`
              : gt`Update ${{ version: plugin.pendingManifest.version }} waiting`}
          </Text>
        </View>
        {props.canReview ? (
          <Button
            size="compact"
            tone="primary"
            label={gt({ context: "button, reviews a plugin update" })`Review`}
            accessibilityLabel={gt`Review ${{ name }}`}
            onPress={() =>
              navigation.navigate("FwaiPluginReview", {
                environmentId: props.environmentId,
                pluginId: plugin.id,
              })
            }
          />
        ) : null}
      </View>
    </FwaiDecisionCard>
  );
}
