import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_CAP_COPY,
  CHAT_BOT_CAP_PERMISSIONS,
  CHAT_COPY,
  chatBotCapAllowed,
  chatBotCapFrom,
  chatBotCapOffCount,
  chatCanSetBotCap,
  chatGroupAccess,
} from "@t3tools/client-runtime/state/chat";
import type { ChatConversationSummary, ChatGroupPermission } from "@t3tools/contracts";
import { FWAI_PERMISSION_DESCRIPTIONS } from "@t3tools/shared/fwaiPermissionsCopy";
import { useMessages } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { cn } from "../../lib/utils";
import { reportChatResult, useChatSelfId } from "./chatPeople";
import { DialogShell } from "./FwaiChatGroupDialogs";

// fwai: the group's cap on its AIs (`chat.bots.cap`) in the details card: its owner and admins
// change it, every member reads it once one is set.

export function BotCapSection(props: {
  readonly summary: ChatConversationSummary;
  readonly member: boolean;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const [open, setOpen] = useState(false);
  const canSet = props.member && chatCanSetBotCap(chatGroupAccess(props.summary, selfId));
  if (!props.member || (!canSet && group.botCap === null)) return null;
  const off = chatBotCapOffCount(group.botCap);
  return (
    <section className="border-t border-border p-1.5" data-chat-group-bot-cap="">
      <div className="flex items-center gap-2 px-1.5 py-1">
        <ShieldIcon className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{m(CHAT_BOT_CAP_COPY.title)}</span>
          <span className="block truncate text-2xs text-muted-foreground">
            {!group.loaded
              ? m(CHAT_COPY.loading)
              : off === 0
                ? m(CHAT_BOT_CAP_COPY.none)
                : m(CHAT_BOT_CAP_COPY.limited(off))}
          </span>
        </span>
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={!group.loaded}
          onClick={() => setOpen(true)}
        >
          {canSet ? m(CHAT_BOT_CAP_COPY.edit) : m(CHAT_BOT_CAP_COPY.view)}
        </Button>
      </div>
      {open ? (
        <BotCapDialog summary={props.summary} canSet={canSet} onClose={() => setOpen(false)} />
      ) : null}
    </section>
  );
}

function BotCapDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly canSet: boolean;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const setCap = useAtomCommand(chat.setBotCap, { reportFailure: false });
  const [draft, setDraft] = useState<ReadonlySet<ChatGroupPermission> | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = chatBotCapAllowed(group.botCap);
  // Read-only viewers and an untouched editor follow the group's cap as it changes.
  const allowed = props.canSet && draft !== null ? draft : saved;
  const dirty = chatBotCapFrom(allowed)?.join() !== chatBotCapFrom(saved)?.join();
  const editable = props.canSet && group.loaded && !busy;
  const toggle = (permission: ChatGroupPermission, on: boolean) => {
    const next = new Set(allowed);
    if (on) next.add(permission);
    else next.delete(permission);
    setDraft(next);
  };
  const submit = async () => {
    setBusy(true);
    const result = await setCap({ conversationId: props.summary.id, cap: chatBotCapFrom(allowed) });
    setBusy(false);
    reportChatResult(result);
    if (result._tag === "Success") props.onClose();
  };
  return (
    <DialogShell
      title={m(CHAT_BOT_CAP_COPY.title)}
      description={m(props.canSet ? CHAT_BOT_CAP_COPY.detail : CHAT_BOT_CAP_COPY.readOnly)}
      onClose={props.onClose}
      busy={busy}
      footer={
        props.canSet ? (
          <>
            <Button variant="outline" size="sm" disabled={busy} onClick={props.onClose}>
              {m(CHAT_COPY.cancel)}
            </Button>
            <Button size="sm" disabled={!editable || !dirty} onClick={() => void submit()}>
              {m(CHAT_BOT_CAP_COPY.save)}
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={props.onClose}>
            {m(CHAT_BOT_CAP_COPY.close)}
          </Button>
        )
      }
    >
      <ul className="flex max-h-[50vh] flex-col overflow-y-auto">
        {CHAT_BOT_CAP_PERMISSIONS.map((permission) => {
          const label = m(FWAI_PERMISSION_DESCRIPTIONS[permission]);
          return (
            <li key={permission}>
              <label
                className={cn(
                  "flex items-start gap-2 rounded-lg px-2.5 py-1.5",
                  props.canSet && "cursor-pointer hover:bg-accent",
                )}
              >
                <span className="min-w-0 flex-1 leading-snug">{label}</span>
                <Switch
                  checked={allowed.has(permission)}
                  disabled={!editable}
                  onCheckedChange={(checked) => toggle(permission, checked)}
                  aria-label={label}
                />
              </label>
            </li>
          );
        })}
      </ul>
    </DialogShell>
  );
}
