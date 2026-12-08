import { CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { BellOffIcon } from "lucide-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Switch } from "../../components/ui/switch";
import { reportChatResult } from "./chatPeople";

/** The details card's "do not disturb" for this conversation: no push notifications to phones. */
export function MuteRow(props: { readonly summary: ChatConversationSummary }) {
  const m = useMessages();
  const setMuted = useAtomCommand(chat.setMuted, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const label = m(CHAT_COPY.mute);
  const change = async (muted: boolean) => {
    setSaving(true);
    reportChatResult(await setMuted({ conversationId: props.summary.id, muted }));
    setSaving(false);
  };
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 hover:bg-accent">
      <BellOffIcon className="size-4 text-muted-foreground" />
      <span className="flex-1">{label}</span>
      <Switch
        checked={props.summary.muted}
        disabled={saving}
        onCheckedChange={(checked) => void change(checked)}
        aria-label={label}
      />
    </label>
  );
}
