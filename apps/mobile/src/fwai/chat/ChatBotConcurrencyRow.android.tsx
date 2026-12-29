// fwai: how many group requests an AI works on at once. Typed in a dialog: Android's `NumberField`
// only steps by one, and each step would be a save.
import { CHAT_BOT_COPY, CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import {
  CHAT_BOT_CONCURRENT_DELIVERIES_MAX,
  ChatBotConcurrentDeliveries,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import type { ChatBotConcurrencyRowProps } from "./ChatBotConcurrencyRow.types";

const isCount = Schema.is(ChatBotConcurrentDeliveries);

export function ChatBotConcurrencyRow(props: ChatBotConcurrencyRowProps) {
  const m = useMessages();
  const label = m(CHAT_BOT_COPY.concurrentDeliveries);
  const ask = (text: string) =>
    Dialog.prompt({
      title: label,
      message: `1–${CHAT_BOT_CONCURRENT_DELIVERIES_MAX}`,
      initialValue: text,
      confirmText: m(CHAT_COPY.save),
      onConfirm: (next) => {
        const count = Number(next);
        if (!isCount(count)) ask(next);
        else if (count !== props.value) props.onChange(count);
      },
    });
  return (
    <ListRow
      label={label}
      detail={String(props.value)}
      disabled={props.disabled}
      onPress={() => ask(String(props.value))}
    />
  );
}
