// fwai: a group AI's permissions on mobile, in the add sheet and its settings sheet: preset, run
// mode, group side and machine side. Only its owner sees this; the machine side changes only on
// the owner's own connected environment.
import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_COPY,
  CHAT_BOT_GRANT_COPY,
  CHAT_BOT_MENTION_POLICIES,
  CHAT_BOT_PRESETS,
  CHAT_BOT_RUN_MODES,
  CHAT_COPY,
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
  chatBotGrantItemInEffect,
  chatBotGrantMachineEditable,
  chatBotGrantOf,
  chatBotGrantSaveFailureText,
  chatBotGrantPickerGranted,
  chatBotGrantPickerResults,
  type ChatBotGrantSectionId,
  chatBotGrantServers,
  chatBotGrantWriteOf,
  chatBotOwnerMayLend,
  chatBotMentionPolicyText,
  chatBotPermissionDescription,
  chatBotPickerInEffectText,
  chatBotPolicyOfWrite,
  chatBotPresetText,
  chatBotRunModeText,
  type ChatGroupAccess,
  chatPersonName,
} from "@t3tools/client-runtime/state/chat";
import type {
  ChatBot,
  ChatBotPolicy,
  ChatConversationSummary,
  EnvironmentId,
  FwaiPermissionId,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Modal, ScrollView, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  type MachineCeiling,
  useBotMachineAccess,
  useEnvironmentName,
  useMachineCeiling,
  useMcpServerNames,
} from "./ChatBotCeiling";
import { reportChatResult } from "./chatPeople";
import { PermissionPicker, type PickerNote } from "./ChatPermissionPicker";

type Resolve = ReturnType<typeof useMessages>;

interface PendingConfirm {
  readonly next: ChatBotGrantDraft;
  readonly ids: ReadonlyArray<FwaiPermissionId>;
}

/**
 * Several ★ permissions at once, a preset's: each off until turned on here. Grant applies the
 * rest of the change with the ones turned on; Cancel leaves the draft as it was.
 */
function ConfirmManySheet(props: {
  readonly pending: PendingConfirm;
  readonly onGrant: (accepted: ReadonlyArray<FwaiPermissionId>) => void;
  readonly onCancel: () => void;
}) {
  const m = useMessages();
  const [accepted, setAccepted] = useState<ReadonlyArray<FwaiPermissionId>>([]);
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onCancel}
    >
      {/* A Modal is its own native hierarchy: measure its own safe area. */}
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <SheetHeader
              presentation="inline"
              title={m(CHAT_BOT_GRANT_COPY.confirmManyTitle)}
              onCancel={props.onCancel}
              confirm={{
                label: m(CHAT_BOT_GRANT_COPY.grant),
                onPress: () => props.onGrant(accepted),
              }}
            />
            <ScrollView contentContainerClassName="gap-3 px-4 pb-8">
              <Text textRole="footnote" className="px-2 text-foreground-muted">
                {m(CHAT_BOT_GRANT_COPY.confirmManyDetail)}
              </Text>
              <ListSection>
                {props.pending.ids.map((id) => (
                  <ListToggleRow
                    key={id}
                    label={chatBotPermissionDescription(id, m)}
                    value={accepted.includes(id)}
                    onValueChange={(on) =>
                      setAccepted((current) =>
                        on ? [...current, id] : current.filter((item) => item !== id),
                      )
                    }
                  />
                ))}
              </ListSection>
            </ScrollView>
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

function itemNotes(item: ChatBotGrantItem, environment: string, m: Resolve): Array<PickerNote> {
  const notes: Array<PickerNote> = [];
  if (item.block === "owner_lacks" || item.block === "always") {
    notes.push({ text: chatBotGrantBlockText(item.block, m), warning: false });
  }
  if (item.groupCapOff) notes.push({ text: m(CHAT_BOT_GRANT_COPY.groupCapOff), warning: true });
  if (item.ceilingOff) {
    notes.push({ text: chatBotCeilingCopy.outside(environment, m), warning: true });
  }
  if (item.ceilingAdds)
    notes.push({ text: chatBotCeilingCopy.adds(environment, m), warning: true });
  return notes;
}

const PICKER_SECTIONS: ReadonlyArray<ChatBotGrantSectionId> = [
  "group",
  "machineWork",
  "machineOps",
];

/** Preset, run mode and every permission; ★ ones are confirmed before they go on. */
export function ChatBotGrantEditor(props: {
  readonly draft: ChatBotGrantDraft;
  readonly base: ChatBotGrantBase;
  readonly environmentId: EnvironmentId;
  readonly onChange: (draft: ChatBotGrantDraft) => void;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const { draft, base } = props;
  const environment = useEnvironmentName(props.environmentId);
  const disabled = props.disabled === true;
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const machineEditable = chatBotGrantMachineEditable(base);
  const servers = useMcpServerNames(
    props.environmentId,
    machineEditable && draft.fwai.includes("fwai.mcp.external"),
  );
  const request = (next: ChatBotGrantDraft) => {
    const ids = chatBotGrantConfirmNeeded(draft, base, next);
    if (ids.length === 0) {
      props.onChange(next);
      return;
    }
    if (ids.length > 1) {
      setPending({ next, ids });
      return;
    }
    const id = ids[0]!;
    void Dialog.confirm({
      title: m(CHAT_BOT_GRANT_COPY.confirmTitle),
      message: `${chatBotPermissionDescription(id, m)}\n\n${m(CHAT_BOT_GRANT_COPY.confirmDetail)}`,
      cancelText: m(CHAT_COPY.cancel),
      confirmText: m(CHAT_BOT_GRANT_COPY.grant),
      destructive: true,
      onConfirm: () => props.onChange(chatBotGrantDraftConfirmed(next, [id])),
    });
  };
  const granted = chatBotGrantPickerGranted(draft, base);
  const machineReadonly = !machineEditable;
  const runMode = chatBotRunModeText(draft.runtimeMode, m);
  const chooseRunMode = () =>
    void Dialog.choose(
      m(CHAT_BOT_GRANT_COPY.runMode),
      CHAT_BOT_RUN_MODES.map((mode) => ({
        text: chatBotRunModeText(mode, m).label,
        onPress: () => props.onChange({ ...draft, runtimeMode: mode }),
      })),
    );
  return (
    <View className="gap-4">
      {base.grant?.converted === "fullAccess" ? (
        <Notice icon="exclamationmark.triangle" message={m(CHAT_BOT_GRANT_COPY.legacyNotice)} />
      ) : null}
      <ListSection title={m(CHAT_BOT_GRANT_COPY.preset)}>
        {CHAT_BOT_PRESETS.map((preset, index) => {
          const text = chatBotPresetText(preset, m);
          return (
            <ListChoiceRow
              key={preset}
              label={text.label}
              description={text.detail}
              selected={draft.preset === preset}
              separated={index > 0}
              disabled={disabled}
              onPress={() => {
                if (preset !== draft.preset) {
                  request(chatBotGrantDraftWithPreset(draft, base, preset));
                }
              }}
            />
          );
        })}
      </ListSection>
      <ListSection title={m(CHAT_BOT_GRANT_COPY.runMode)}>
        <ListActionRow
          icon="chevron.right"
          label={runMode.label}
          description={runMode.detail}
          disabled={disabled}
          onPress={chooseRunMode}
        />
      </ListSection>
      {machineReadonly ? (
        <Notice icon="exclamationmark.triangle" message={m(CHAT_BOT_GRANT_COPY.machineReadonly)} />
      ) : null}
      <PermissionPicker
        summary={chatBotPickerInEffectText(
          granted.filter(chatBotGrantItemInEffect).length,
          granted.length,
          m,
        )}
        granted={granted.map((item) => ({
          id: item.id,
          flags: item.flags,
          removable: item.block === null,
          notes: itemNotes(item, environment, m),
          extra:
            item.id === "fwai.mcp.external" && machineEditable ? (
              servers.length === 0 ? (
                <Text textRole="footnote" className="px-4 py-2 text-foreground-muted">
                  {m(CHAT_BOT_GRANT_COPY.noMcpServers)}
                </Text>
              ) : (
                chatBotGrantServers(draft, base, servers).map((server) => (
                  <ListToggleRow
                    key={server.name}
                    label={server.name}
                    description={[
                      m(CHAT_BOT_GRANT_COPY.mcpServers),
                      ...(server.ceilingOff ? [chatBotCeilingCopy.outside(environment, m)] : []),
                      ...(server.ceilingAdds ? [chatBotCeilingCopy.adds(environment, m)] : []),
                    ].join(" · ")}
                    disabled={disabled}
                    value={server.checked}
                    onValueChange={(on) =>
                      request(chatBotGrantDraftWithServer(draft, server.name, on))
                    }
                  />
                ))
              )
            ) : null,
        }))}
        search={(filter) => chatBotGrantPickerResults(draft, base, filter, m)}
        sections={PICKER_SECTIONS}
        onAdd={(id) => request(chatBotGrantDraftWith(draft, base, id, true))}
        onRemove={(id) => request(chatBotGrantDraftWith(draft, base, id, false))}
        disabled={disabled}
      />
      {pending === null ? null : (
        <ConfirmManySheet
          pending={pending}
          onCancel={() => setPending(null)}
          onGrant={(accepted) => {
            setPending(null);
            props.onChange(
              chatBotGrantDraftWithoutUnconfirmed(
                chatBotGrantDraftConfirmed(pending.next, accepted),
                base,
              ),
            );
          }}
        />
      )}
    </View>
  );
}

/** Who may wake the AI: everyone, the owner's organization, or chosen people. */
export function ChatBotMentionPolicyField(props: {
  readonly policy: Pick<ChatBotPolicy, "mentionPolicy" | "selectedUserIds">;
  readonly members: ReadonlyArray<ChatConversationSummary["members"][number]>;
  readonly disabled?: boolean;
  readonly onChange: (
    change: Pick<ChatBotPolicy, "mentionPolicy"> | Pick<ChatBotPolicy, "selectedUserIds">,
  ) => void;
}) {
  const m = useMessages();
  const { policy } = props;
  const disabled = props.disabled === true;
  return (
    <View className="gap-2">
      <View className="gap-2" pointerEvents={disabled ? "none" : "auto"}>
        <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
          {m(CHAT_BOT_COPY.whoCanMention)}
        </Text>
        <View style={disabled ? { opacity: 0.5 } : undefined}>
          <SegmentedControl
            options={CHAT_BOT_MENTION_POLICIES.map((value) => ({
              value,
              label: chatBotMentionPolicyText(value, m),
            }))}
            selected={policy.mentionPolicy}
            onSelect={(value) => {
              if (value !== policy.mentionPolicy) props.onChange({ mentionPolicy: value });
            }}
          />
        </View>
      </View>
      {policy.mentionPolicy === "selected" ? (
        <ListSection>
          {props.members.map((member) => {
            const name = chatPersonName(member.username, m);
            const chosen = policy.selectedUserIds.includes(member.userId);
            return (
              <ListToggleRow
                key={member.userId}
                label={name}
                disabled={disabled}
                value={chosen}
                onValueChange={(checked) =>
                  props.onChange({
                    selectedUserIds: checked
                      ? [...policy.selectedUserIds, member.userId]
                      : policy.selectedUserIds.filter((id) => id !== member.userId),
                  })
                }
              />
            );
          })}
        </ListSection>
      ) : null}
    </View>
  );
}

/** Its settings' permissions: read the ceiling when the client may change it, save both. */
export function ChatBotPermissionsSettings(props: {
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
    <View className="gap-3">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {m(CHAT_BOT_GRANT_COPY.permissions)}
      </Text>
      {props.loading ? (
        <Text textRole="footnote" className="px-2 text-foreground-muted">
          {m(CHAT_BOT_GRANT_COPY.loading)}
        </Text>
      ) : (
        <ChatBotGrantEditor
          draft={draft}
          base={base}
          environmentId={bot.environmentId}
          onChange={setDraft}
          disabled={busy}
        />
      )}
      {error !== null ? (
        <Text textRole="footnote" className="px-2 text-danger-foreground">
          {error}
        </Text>
      ) : null}
      {changed && !props.loading ? (
        <Button
          label={m(
            busy
              ? CHAT_BOT_GRANT_COPY.saving
              : adds === null
                ? CHAT_BOT_GRANT_COPY.savePermissions
                : CHAT_BOT_GRANT_COPY.saveAddingToCeiling,
          )}
          tone="primary"
          fullWidth
          loading={busy}
          disabled={busy}
          onPress={() => void save()}
        />
      ) : null}
    </View>
  );
}
