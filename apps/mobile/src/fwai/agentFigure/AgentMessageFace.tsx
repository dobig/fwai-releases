import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { FWAI_BOT_NAME, type ThreadId } from "@t3tools/contracts";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { AgentGlyph } from "./AgentGlyph";

/** The agent's face and name on what it says in its own conversation, always wide awake. */
export function AgentMessageFace({ threadId }: { readonly threadId: ThreadId | undefined }) {
  if (threadId === undefined || !isPersonalAgentWindowThreadId(threadId)) return null;
  return (
    <View className="flex-row items-center gap-2 pb-1">
      <AgentGlyph mood="awake" size={24} />
      <Text className="font-t3-medium text-sm text-foreground">{FWAI_BOT_NAME}</Text>
    </View>
  );
}
