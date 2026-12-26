// fwai: the Inbox's group AI approvals: each card as the group and the thread draw it, answered in
// place, with a way into the thread it waits in. They go as soon as they are answered or end.
import { useGT } from "gt-react-native";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useSelectWorkspaceDetail } from "../../features/layout/workspace/useSelectWorkspaceDetail";
import type { FwaiGroupApproval } from "../confirmCards/confirmCardsState";
import { FwaiConfirmCardItem } from "../confirmCards/FwaiConfirmCards";

export function FwaiInboxApprovals(props: {
  readonly approvals: ReadonlyArray<FwaiGroupApproval>;
}) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  if (props.approvals.length === 0) return null;
  return (
    <View className="gap-3 px-4 pt-3">
      {props.approvals.map(({ environmentId, card }) => (
        <FwaiConfirmCardItem
          key={`${environmentId}/${card.cardId}`}
          environmentId={environmentId}
          card={card}
          footer={
            <Pressable
              accessibilityRole="link"
              hitSlop={8}
              onPress={() =>
                selectDetail({
                  name: "Thread",
                  params: { environmentId: String(environmentId), threadId: String(card.threadId) },
                })
              }
              className="flex-row items-center gap-1.5 self-start pt-1 active:opacity-70"
            >
              <SymbolView
                name="arrow.up.right"
                size={14}
                tintColorClassName="accent-primary-text"
              />
              <Text className="font-t3-medium text-sm text-primary-text">{gt`Open thread`}</Text>
            </Pressable>
          }
        />
      ))}
    </View>
  );
}
