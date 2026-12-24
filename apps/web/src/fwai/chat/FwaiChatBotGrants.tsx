// fwai: a group AI's permissions on web and desktop, in the add dialog and its settings: preset,
// run mode, group side and machine side, each item with its description and risk flags. Only its
// owner sees this; the machine side changes only on the owner's own connected environment.
import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_GRANT_COPY,
  CHAT_BOT_PRESETS,
  CHAT_BOT_RUN_MODES,
  type ChatBotGrantBase,
  chatBotCeilingCopy,
  chatBotGrantBlockText,
  chatBotGrantCeilingAdds,
  chatBotGrantConfirmNeeded,
  type ChatBotGrantDraft,
  chatBotGrantDraft,
  chatBotGrantDraftChanged,
  chatBotGrantDraftConfirmed,
  chatBotGrantDraftRebased,
  chatBotGrantDraftSaved,
  chatBotGrantDraftWith,
  chatBotGrantDraftWithoutUnconfirmed,
  chatBotGrantDraftWithPreset,
  chatBotGrantDraftWithServer,
  type ChatBotGrantItem,
  chatBotGrantOf,
  chatBotGrantSaveFailureText,
  chatBotGrantItemInEffect,
  chatBotGrantMachineEditable,
  chatBotGrantPickerGranted,
  chatBotGrantPickerResults,
  type ChatBotGrantSectionId,
  chatBotGrantServers,
  chatBotGrantWriteOf,
  chatBotOwnerMayLend,
  chatBotPermissionDescription,
  chatBotPickerInEffectText,
  chatBotPolicyOfWrite,
  chatBotPresetText,
  chatBotRunModeKey,
  chatBotRunModeOfKey,
  chatBotRunModeText,
  type ChatGroupAccess,
} from "@t3tools/client-runtime/state/chat";
import {
  type ChatBot,
  type ChatBotPreset,
  type ChatConversationSummary,
  type EnvironmentId,
  type FwaiPermissionId,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { AlertTriangleIcon } from "lucide-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import { reportChatResult } from "./chatPeople";
import {
  type MachineCeiling,
  useBotMachineAccess,
  useEnvironmentName,
  useMachineCeiling,
  useMcpServerNames,
} from "./FwaiChatBotCeiling";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { PermissionPicker } from "./FwaiPermissionPicker";

const PICKER_SECTIONS: ReadonlyArray<ChatBotGrantSectionId> = [
  "group",
  "machineWork",
  "machineOps",
];

interface PendingConfirm {
  readonly next: ChatBotGrantDraft;
  readonly ids: ReadonlyArray<FwaiPermissionId>;
}

/** One ★ permission: its description and a second yes. */
function ConfirmOne(props: {
  readonly pending: PendingConfirm;
  readonly onConfirm: (draft: ChatBotGrantDraft) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const id = props.pending.ids[0]!;
  return (
    <ChatConfirmDialog
      title={m(CHAT_BOT_GRANT_COPY.confirmTitle)}
      detail={`${chatBotPermissionDescription(id, m)} ${m(CHAT_BOT_GRANT_COPY.confirmDetail)}`}
      confirmLabel={m(CHAT_BOT_GRANT_COPY.grant)}
      onConfirm={async () => props.onConfirm(chatBotGrantDraftConfirmed(props.pending.next, [id]))}
      onClose={props.onClose}
    />
  );
}

/** Several ★ permissions at once, a preset's: each turned on by hand, the rest left out. */
function ConfirmMany(props: {
  readonly pending: PendingConfirm;
  readonly base: ChatBotGrantBase;
  readonly onConfirm: (draft: ChatBotGrantDraft) => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const [accepted, setAccepted] = useState<ReadonlyArray<FwaiPermissionId>>([]);
  return (
    <ChatConfirmDialog
      title={m(CHAT_BOT_GRANT_COPY.confirmManyTitle)}
      detail={m(CHAT_BOT_GRANT_COPY.confirmManyDetail)}
      confirmLabel={m(CHAT_BOT_GRANT_COPY.grant)}
      onConfirm={async () =>
        props.onConfirm(
          chatBotGrantDraftWithoutUnconfirmed(
            chatBotGrantDraftConfirmed(props.pending.next, accepted),
            props.base,
          ),
        )
      }
      onClose={props.onClose}
    >
      <ul
        className="mt-2 flex max-h-72 flex-col gap-1 overflow-y-auto"
        data-chat-bot-confirm-many=""
      >
        {props.pending.ids.map((id) => (
          <li key={id}>
            <label className="flex items-start gap-2 py-1 text-sm">
              <Switch
                size="sm"
                className="mt-0.5"
                checked={accepted.includes(id)}
                onCheckedChange={(checked) =>
                  setAccepted((current) =>
                    checked ? [...current, id] : current.filter((item) => item !== id),
                  )
                }
              />
              <span>{chatBotPermissionDescription(id, m)}</span>
            </label>
          </li>
        ))}
      </ul>
    </ChatConfirmDialog>
  );
}

/** What a granted row says under it: fixed, not in effect, or added to the ceiling on save. */
function ItemNotes(props: { readonly item: ChatBotGrantItem; readonly environment: string }) {
  const m = useMessages();
  const { item } = props;
  return (
    <>
      {item.block === "owner_lacks" || item.block === "always" ? (
        <span className="block text-xs text-muted-foreground">
          {chatBotGrantBlockText(item.block, m)}
        </span>
      ) : null}
      {item.groupCapOff ? (
        <span
          className="block text-xs text-warning-foreground"
          data-chat-bot-permission-group-cap-off=""
        >
          {m(CHAT_BOT_GRANT_COPY.groupCapOff)}
        </span>
      ) : null}
      {item.ceilingOff ? (
        <span
          className="block text-xs text-warning-foreground"
          data-chat-bot-permission-ceiling-off=""
        >
          {chatBotCeilingCopy.outside(props.environment, m)}
        </span>
      ) : null}
      {item.ceilingAdds ? (
        <span
          className="block text-xs text-warning-foreground"
          data-chat-bot-permission-ceiling-adds=""
        >
          {chatBotCeilingCopy.adds(props.environment, m)}
        </span>
      ) : null}
    </>
  );
}

/** Preset, run mode and every permission; ★ ones are confirmed before they go on. */
export function BotGrantEditor(props: {
  readonly draft: ChatBotGrantDraft;
  readonly base: ChatBotGrantBase;
  readonly environmentId: EnvironmentId;
  readonly onChange: (draft: ChatBotGrantDraft) => void;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const { draft, base } = props;
  const environment = useEnvironmentName(props.environmentId);
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const machineEditable = chatBotGrantMachineEditable(base);
  const servers = useMcpServerNames(
    props.environmentId,
    machineEditable && draft.fwai.includes("fwai.mcp.external"),
  );
  const request = (next: ChatBotGrantDraft) => {
    const ids = chatBotGrantConfirmNeeded(draft, base, next);
    if (ids.length === 0) props.onChange(next);
    else setPending({ next, ids });
  };
  const disabled = props.disabled === true;
  const granted = chatBotGrantPickerGranted(draft, base);
  const machineReadonly = !machineEditable;
  const preset = chatBotPresetText(draft.preset, m);
  return (
    <div className="flex flex-col gap-3" data-chat-bot-grant-editor="">
      {base.grant?.converted === "fullAccess" ? (
        <div
          role="note"
          className="flex gap-2 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2.5 text-xs text-warning-foreground"
          data-chat-bot-legacy-notice=""
        >
          <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          <span>{m(CHAT_BOT_GRANT_COPY.legacyNotice)}</span>
        </div>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {m(CHAT_BOT_GRANT_COPY.preset)}
        </span>
        <ToggleGroup
          aria-label={m(CHAT_BOT_GRANT_COPY.preset)}
          value={[draft.preset]}
          disabled={props.disabled}
          onValueChange={(next) => {
            const picked = CHAT_BOT_PRESETS.find((option) => option === next[0]);
            if (picked !== undefined && picked !== draft.preset) {
              request(chatBotGrantDraftWithPreset(draft, base, picked as ChatBotPreset));
            }
          }}
        >
          {CHAT_BOT_PRESETS.map((option) => (
            <Toggle key={option} value={option}>
              {chatBotPresetText(option, m).label}
            </Toggle>
          ))}
        </ToggleGroup>
        <span className="text-xs text-muted-foreground">{preset.detail}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {m(CHAT_BOT_GRANT_COPY.runMode)}
        </span>
        <Select
          value={chatBotRunModeKey(draft.runtimeMode)}
          disabled={props.disabled}
          onValueChange={(value) =>
            value !== null && props.onChange({ ...draft, runtimeMode: chatBotRunModeOfKey(value) })
          }
        >
          <SelectTrigger aria-label={m(CHAT_BOT_GRANT_COPY.runMode)} size="sm">
            <SelectValue>{chatBotRunModeText(draft.runtimeMode, m).label}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {CHAT_BOT_RUN_MODES.map((mode) => (
              <SelectItem key={chatBotRunModeKey(mode)} value={chatBotRunModeKey(mode)}>
                {chatBotRunModeText(mode, m).label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <span className="text-xs text-muted-foreground">
          {chatBotRunModeText(draft.runtimeMode, m).detail}
        </span>
      </div>
      <div className="flex flex-col gap-2" aria-disabled={disabled}>
        {machineReadonly ? (
          <p
            role="note"
            className="flex gap-2 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-xs text-warning-foreground"
            data-chat-bot-machine-readonly=""
          >
            <AlertTriangleIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <span>{m(CHAT_BOT_GRANT_COPY.machineReadonly)}</span>
          </p>
        ) : null}
        <PermissionPicker
          rowAttribute="data-chat-bot-permission"
          summary={
            <span
              className="text-xs text-muted-foreground tabular-nums"
              data-chat-bot-permissions-in-effect=""
            >
              {chatBotPickerInEffectText(
                granted.filter(chatBotGrantItemInEffect).length,
                granted.length,
                m,
              )}
            </span>
          }
          granted={granted.map((item) => ({
            id: item.id,
            flags: item.flags,
            removable: item.block === null,
            notes: <ItemNotes item={item} environment={environment} />,
            extra:
              item.id === "fwai.mcp.external" && machineEditable ? (
                <div className="ms-1 mt-1 mb-1 flex flex-col gap-1" data-chat-bot-mcp-servers="">
                  <span className="text-xs text-muted-foreground">
                    {m(CHAT_BOT_GRANT_COPY.mcpServers)}
                  </span>
                  {servers.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      {m(CHAT_BOT_GRANT_COPY.noMcpServers)}
                    </span>
                  ) : (
                    chatBotGrantServers(draft, base, servers).map((server) => (
                      <div key={server.name} data-chat-bot-mcp-server={server.name}>
                        <label className="flex items-center gap-2 text-sm">
                          <Switch
                            size="sm"
                            checked={server.checked}
                            disabled={disabled}
                            onCheckedChange={(on) =>
                              request(chatBotGrantDraftWithServer(draft, server.name, on))
                            }
                          />
                          {server.name}
                        </label>
                        {server.ceilingOff ? (
                          <span
                            className="block ms-9 text-xs text-warning-foreground"
                            data-chat-bot-permission-ceiling-off=""
                          >
                            {chatBotCeilingCopy.outside(environment, m)}
                          </span>
                        ) : null}
                        {server.ceilingAdds ? (
                          <span
                            className="block ms-9 text-xs text-warning-foreground"
                            data-chat-bot-permission-ceiling-adds=""
                          >
                            {chatBotCeilingCopy.adds(environment, m)}
                          </span>
                        ) : null}
                      </div>
                    ))
                  )}
                </div>
              ) : null,
          }))}
          search={(filter) => chatBotGrantPickerResults(draft, base, filter, m)}
          sections={PICKER_SECTIONS}
          onAdd={(id) => request(chatBotGrantDraftWith(draft, base, id, true))}
          onRemove={(id) => request(chatBotGrantDraftWith(draft, base, id, false))}
          disabled={disabled}
        />
      </div>
      {pending === null ? null : pending.ids.length === 1 ? (
        <ConfirmOne pending={pending} onConfirm={props.onChange} onClose={() => setPending(null)} />
      ) : (
        <ConfirmMany
          pending={pending}
          base={base}
          onConfirm={props.onChange}
          onClose={() => setPending(null)}
        />
      )}
    </div>
  );
}

/** Its settings' permissions: read the ceiling when the client may change it, save both. */
export function BotPermissionsSettings(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot;
  readonly access: ChatGroupAccess;
}) {
  const { bot } = props;
  const groupCap = useAtomValue(chat.groupAtom(props.summary.id)).botCap;
  const machineAccess = useBotMachineAccess(bot.environmentId);
  const machine = useMachineCeiling(bot.environmentId, machineAccess);
  const ceiling = machine.ceiling;
  const base: ChatBotGrantBase = {
    grant: chatBotGrantOf(bot),
    ceiling: ceiling ?? null,
    machineEditable: machineAccess && ceiling != null,
    ownerMay: chatBotOwnerMayLend(props.access),
    groupCap,
  };
  return (
    <PermissionsDraft
      key={`${bot.environmentId}:${bot.id}`}
      summary={props.summary}
      bot={bot}
      base={base}
      loading={ceiling === undefined}
      writeCeiling={machine.write}
    />
  );
}

interface DraftState {
  /** The draft's machine side was taken from a base this editable or not. */
  readonly machineEditable: boolean;
  readonly initial: ChatBotGrantDraft;
  readonly draft: ChatBotGrantDraft;
}

function PermissionsDraft(props: {
  readonly summary: ChatConversationSummary;
  readonly bot: ChatBot;
  readonly base: ChatBotGrantBase;
  readonly loading: boolean;
  readonly writeCeiling: MachineCeiling["write"];
}) {
  const m = useMessages();
  const { bot, base } = props;
  const update = useAtomCommand(chat.updateBot, { reportFailure: false });
  const [state, setState] = useState<DraftState>(() => {
    const initial = chatBotGrantDraft(base, bot.policy);
    return { machineEditable: base.machineEditable, initial, draft: initial };
  });
  // The ceiling was read or lost: the machine side follows, the owner's other edits stay.
  if (state.machineEditable !== base.machineEditable) {
    setState({
      machineEditable: base.machineEditable,
      initial: chatBotGrantDraftRebased(state.initial, base),
      draft: chatBotGrantDraftRebased(state.draft, base),
    });
  }
  const { draft, initial } = state;
  const setDraft = (next: ChatBotGrantDraft) =>
    setState((current) => ({ ...current, draft: next }));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = chatBotGrantDraftChanged(draft, initial) || base.grant?.converted !== undefined;
  const adds = chatBotGrantCeilingAdds(draft, base);
  const save = async () => {
    setBusy(true);
    setError(null);
    const write = chatBotGrantWriteOf(draft, base);
    // What it newly grants past the ceiling goes there first, as the owner confirmed.
    if (write.ceilingAdd !== null) {
      const failed = await props.writeCeiling({
        ceiling: write.ceilingAdd,
        add: true,
        confirmHighRisk: write.confirmHighRisk,
      });
      if (failed !== null) {
        setError(chatBotGrantSaveFailureText(failed, m));
        setBusy(false);
        return;
      }
    }
    const result = await update({
      conversationId: props.summary.id,
      botId: bot.id,
      policy: chatBotPolicyOfWrite(bot.policy, write.grant),
      grant: write.grant,
      confirmHighRisk: write.confirmHighRisk,
    });
    reportChatResult(result);
    if (result._tag === "Success") {
      const saved = chatBotGrantDraftSaved(draft);
      setState((current) => ({ ...current, initial: saved, draft: saved }));
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-col gap-2" data-chat-bot-permissions="">
      <span className="text-xs font-medium text-muted-foreground">
        {m(CHAT_BOT_GRANT_COPY.permissions)}
      </span>
      {props.loading ? (
        <p className="text-xs text-muted-foreground" data-chat-bot-permissions-loading="">
          {m(CHAT_BOT_GRANT_COPY.loading)}
        </p>
      ) : (
        <BotGrantEditor
          draft={draft}
          base={base}
          environmentId={bot.environmentId}
          onChange={setDraft}
          disabled={busy}
        />
      )}
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {changed && !props.loading ? (
        <Button size="sm" className="self-end" disabled={busy} onClick={() => void save()}>
          {m(
            busy
              ? CHAT_BOT_GRANT_COPY.saving
              : adds === null
                ? CHAT_BOT_GRANT_COPY.savePermissions
                : CHAT_BOT_GRANT_COPY.saveAddingToCeiling,
          )}
        </Button>
      ) : null}
    </div>
  );
}
