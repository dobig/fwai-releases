// fwai: how many group requests an AI works on at once, typed or stepped, saved once settled.
import { CHAT_BOT_COPY } from "@t3tools/client-runtime/state/chat";
import { CHAT_BOT_CONCURRENT_DELIVERIES_MAX } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useState } from "react";

import { commitNumberFieldOnEnter } from "../../components/settings/commitNumberFieldOnEnter";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../components/ui/number-field";

const WHOLE_NUMBER: Intl.NumberFormatOptions = { maximumFractionDigits: 0 };

export function BotConcurrencyField(props: {
  readonly value: number;
  readonly disabled: boolean;
  readonly onSave: (count: number) => Promise<void>;
}) {
  const m = useMessages();
  // What the field shows until it is saved; undefined shows the saved number.
  const [draft, setDraft] = useState<number | null>();
  const [saving, setSaving] = useState<number>();
  const commit = async (next: number | null) => {
    if (next === null || next === (saving ?? props.value)) {
      setDraft(saving);
      return;
    }
    setDraft(next);
    setSaving(next);
    await props.onSave(next);
    // A later number still being typed or saved stays.
    setDraft((current) => (current === next ? undefined : current));
    setSaving((current) => (current === next ? undefined : current));
  };
  return (
    <NumberField
      value={draft === undefined ? props.value : draft}
      min={1}
      max={CHAT_BOT_CONCURRENT_DELIVERIES_MAX}
      format={WHOLE_NUMBER}
      disabled={props.disabled}
      size="sm"
      className="w-32"
      onValueChange={setDraft}
      onValueCommitted={(next) => void commit(next)}
    >
      <NumberFieldGroup>
        <NumberFieldDecrement aria-label={m(CHAT_BOT_COPY.fewerConcurrentDeliveries)} />
        <NumberFieldInput
          aria-label={m(CHAT_BOT_COPY.concurrentDeliveries)}
          onKeyDown={commitNumberFieldOnEnter}
        />
        <NumberFieldIncrement aria-label={m(CHAT_BOT_COPY.moreConcurrentDeliveries)} />
      </NumberFieldGroup>
    </NumberField>
  );
}
