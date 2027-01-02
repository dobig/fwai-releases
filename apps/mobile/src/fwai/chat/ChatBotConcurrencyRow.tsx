// fwai: how many group requests an AI works on at once.
import { CHAT_BOT_COPY } from "@t3tools/client-runtime/state/chat";
import { CHAT_BOT_CONCURRENT_DELIVERIES_MAX } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";

import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { NumberField } from "../../components/ui/NumberField";
import type { ChatBotConcurrencyRowProps } from "./ChatBotConcurrencyRow.types";

export function ChatBotConcurrencyRow(props: ChatBotConcurrencyRowProps) {
  const label = useMessages()(CHAT_BOT_COPY.concurrentDeliveries);
  return (
    <ListRowLayout
      label={label}
      disabled={props.disabled}
      accessory={
        <NumberField
          label={label}
          min={1}
          max={CHAT_BOT_CONCURRENT_DELIVERIES_MAX}
          value={props.value}
          disabled={props.disabled}
          onValueChange={props.onChange}
        />
      }
    />
  );
}
