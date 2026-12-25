// fwai: what an AI's owner tells it it is for, in the add and settings sheets; members read it.
import { CHAT_BOT_COPY } from "@t3tools/client-runtime/state/chat";
import { CHAT_BOT_INSTRUCTIONS_MAX_LENGTH } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";

export function ChatBotInstructionsEditor(props: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly visible: boolean;
  readonly onVisibleChange: (visible: boolean) => void;
}) {
  const m = useMessages();
  return (
    <ListSection
      title={m(CHAT_BOT_COPY.instructions)}
      trailing={
        <Text textRole="footnote" className="px-2 text-foreground-muted tabular-nums">
          {`${props.value.length}/${CHAT_BOT_INSTRUCTIONS_MAX_LENGTH}`}
        </Text>
      }
    >
      <View className="bg-grouped-card px-4 py-1">
        <TextInput
          accessibilityLabel={m(CHAT_BOT_COPY.instructions)}
          placeholder={m(CHAT_BOT_COPY.instructionsPlaceholder)}
          placeholderTextColorClassName="accent-foreground-muted"
          maxLength={CHAT_BOT_INSTRUCTIONS_MAX_LENGTH}
          multiline
          textAlignVertical="top"
          value={props.value}
          onChangeText={props.onChange}
          className="max-h-60 min-h-24 border-0 bg-transparent py-2.5 text-base text-foreground"
        />
      </View>
      <ListToggleRow
        label={m(CHAT_BOT_COPY.instructionsPublic)}
        value={props.visible}
        onValueChange={props.onVisibleChange}
      />
    </ListSection>
  );
}

export function ChatBotInstructionsText(props: { readonly text: string }) {
  const m = useMessages();
  return (
    <ListSection title={m(CHAT_BOT_COPY.instructions)}>
      <View className="bg-grouped-card px-4 py-3">
        <Text selectable className="text-base text-foreground">
          {props.text}
        </Text>
      </View>
    </ListSection>
  );
}
