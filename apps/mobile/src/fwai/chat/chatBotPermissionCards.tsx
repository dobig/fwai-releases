// fwai: a group AI's permission cards on mobile (the permissions design §7): under the AI's reply,
// whole for its owner, who answers here; a line for whoever asked and the group's admins, who may
// withdraw it. The owner's waiting cards are listed in the AI's settings too.
import { useAtomValue } from "@effect/atom-react";
import {
  FWAI_BOT_PERMISSION_COPY,
  fwaiBotPermissionCopy,
  fwaiCanWithdrawPermissionCard,
  fwaiPermissionAboveGroupCap,
  fwaiPermissionApproval,
  fwaiPermissionCardOutcome,
  fwaiPermissionCardsOfAi,
  fwaiPermissionCardsUnder,
  fwaiPermissionCardView,
  fwaiPermissionAboveCeiling,
  fwaiPermissionCeilingNote,
  fwaiPermissionCeilingPlan,
  fwaiPermissionDefaultSelection,
  fwaiPermissionIsHighRisk,
  fwaiPermissionSelectionAfter,
  fwaiPermissionText,
} from "@t3tools/client-runtime/state/fwai-bot-permissions";
import { chatGroupAccess } from "@t3tools/client-runtime/state/chat";
import type {
  ChatBot,
  ChatBotGroupCap,
  ChatBotPermissionRequest,
  ChatBotPermissionRequestItem,
  ChatConversationSummary,
  FwaiPermissionId,
  RelayChatBotPermissionDecisionRequest,
  RelayChatBotPermissionRequestsResponse,
} from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { chat } from "../../state/chat";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { FwaiDecisionCard, FwaiDecisionTitle } from "../decisionCard/FwaiDecisionCard";
import { useBotMachineAccess, useEnvironmentName, useMachineCeiling } from "./ChatBotCeiling";
import { reportChatResult, useChatSelfId } from "./chatPeople";

function Action(props: {
  readonly label: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly primary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      disabled={props.disabled === true}
      onPress={props.onPress}
      className={
        props.primary === true
          ? "rounded-full bg-primary px-3 py-1 active:opacity-60"
          : "rounded-full px-2 py-1 active:opacity-60"
      }
      style={props.disabled === true ? { opacity: 0.5 } : undefined}
    >
      <Text
        className={
          props.primary === true
            ? "font-t3-medium text-xs text-primary-foreground"
            : "font-t3-medium text-xs text-primary-text"
        }
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const NO_ITEMS: ReadonlyArray<ChatBotPermissionRequestItem> = [];

function OwnerCard(props: {
  readonly card: ChatBotPermissionRequest;
  readonly bot: ChatBot;
  /** The group's cap on its AIs; an item past it waits for an admin to widen it. */
  readonly botCap: ChatBotGroupCap;
  readonly onAnswered?: (view: RelayChatBotPermissionRequestsResponse) => void;
}) {
  const m = useMessages();
  const { card } = props;
  const items = card.items ?? NO_ITEMS;
  const decide = useAtomCommand(chat.decideBotPermission, { reportFailure: false });
  const [selected, setSelected] = useState<ReadonlyArray<FwaiPermissionId>>(() =>
    fwaiPermissionDefaultSelection(card, props.botCap),
  );
  // Another request merged into the card: new plain items checked, dropped ones unchecked.
  const [seenItems, setSeenItems] = useState(items);
  if (seenItems !== items) {
    setSeenItems(items);
    setSelected(fwaiPermissionSelectionAfter(selected, seenItems, items, props.botCap));
  }
  // "Approve" grants for good; "Only this once" lets this request through alone.
  const always = true;
  const [confirming, setConfirming] = useState<"always" | "once" | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"ceiling" | "once" | "onceUnreachable" | null>(null);
  // The bot's environment adds what is approved for good to its ceiling, and lets what is past it
  // only for this once through once, both on the owner's own session there.
  const reachable = useBotMachineAccess(props.bot.environmentId);
  const environment = useEnvironmentName(props.bot.environmentId);
  const machine = useMachineCeiling(props.bot.environmentId, reachable);
  const allowOnce = useAtomCommand(serverEnvironment.allowChatBotOnce, { reportFailure: false });
  const high = selected.some(fwaiPermissionIsHighRisk);
  const canApprove = !busy && selected.length > 0 && !(reachable && machine.ceiling === undefined);
  const send = async (decision: RelayChatBotPermissionDecisionRequest) => {
    setBusy(true);
    setFailure(null);
    const fail = (why: NonNullable<typeof failure>) => {
      setBusy(false);
      setFailure(why);
    };
    const plan =
      decision.decision === "approve"
        ? fwaiPermissionCeilingPlan(decision, items, machine.ceiling)
        : { add: null, once: [] };
    if (plan.once.length > 0) {
      if (!reachable) return fail("onceUnreachable");
      const allowed = await allowOnce({
        environmentId: props.bot.environmentId,
        input: {
          botId: card.botId,
          requestId: card.id,
          deliveryIds: card.requesters
            .filter((entry) => entry.cancelledBy === undefined)
            .map((entry) => entry.deliveryId),
          fwai: [...plan.once],
          expiresAt: card.expiresAt,
          confirmHighRisk: plan.once.filter(fwaiPermissionIsHighRisk),
        },
      });
      if (allowed._tag === "Failure") return fail("once");
    }
    if (
      plan.add !== null &&
      reachable &&
      (await machine.write({ ceiling: plan.add, add: true })) !== null
    ) {
      return fail("ceiling");
    }
    const result = await decide({
      conversationId: card.conversationId,
      requestId: card.id,
      decision,
    });
    setBusy(false);
    if (result._tag === "Success") props.onAnswered?.(result.value);
    reportChatResult(result);
  };
  const approve = (how: "always" | "once") => {
    // Checking any high-risk permission asks twice (§7.5).
    if (high && confirming !== how) return setConfirming(how);
    void send(fwaiPermissionApproval(selected, how === "always"));
  };
  const live = card.requesters.filter((entry) => entry.cancelledBy === undefined);
  const nameOf = (entry: (typeof live)[number]) => `@${entry.rootUsername ?? entry.rootUserId}`;
  const planned = fwaiPermissionCeilingPlan(
    fwaiPermissionApproval(selected, always),
    items,
    machine.ceiling,
  );
  const noteOf = (item: ChatBotPermissionRequestItem) => {
    const note = fwaiPermissionCeilingNote(
      item.permission,
      fwaiPermissionAboveCeiling(item, machine.ceiling),
      always,
    );
    if (note === null) return [];
    return [
      note === "adds"
        ? fwaiBotPermissionCopy.aboveCeiling(environment, m)
        : fwaiBotPermissionCopy.aboveCeilingOnce(environment, m),
    ];
  };
  return (
    <View className="gap-2">
      <Text className="text-sm text-foreground">
        {fwaiBotPermissionCopy.asked(props.bot.name, live.map(nameOf).join(", "), m)}
      </Text>
      {live.map((entry) =>
        entry.excerpt === undefined || entry.excerpt === "" ? null : (
          <Text
            key={entry.deliveryId}
            className="border-l-2 border-border pl-2 text-xs text-foreground-muted"
          >
            {live.length > 1 ? `${nameOf(entry)}: ` : ""}
            {entry.excerpt}
          </Text>
        ),
      )}
      <ListSection>
        {items.map((item) => (
          <ListToggleRow
            key={item.permission}
            label={
              fwaiPermissionIsHighRisk(item.permission)
                ? `${item.permission} · ${m(FWAI_BOT_PERMISSION_COPY.highRisk)}`
                : item.permission
            }
            description={[
              fwaiPermissionText(item.permission, m),
              ...(item.resource === undefined ? [] : [item.resource]),
              ...noteOf(item),
              ...(fwaiPermissionAboveGroupCap(item.permission, props.botCap)
                ? [m(FWAI_BOT_PERMISSION_COPY.aboveGroupCap)]
                : []),
            ].join(" ")}
            disabled={busy || fwaiPermissionAboveGroupCap(item.permission, props.botCap)}
            value={selected.includes(item.permission)}
            onValueChange={(checked) => {
              setConfirming(null);
              setSelected((current) =>
                checked
                  ? [...current, item.permission]
                  : current.filter((id) => id !== item.permission),
              );
            }}
          />
        ))}
      </ListSection>
      {high ? (
        <Text className="text-xs text-foreground-muted">
          {m(FWAI_BOT_PERMISSION_COPY.alwaysHighRisk)}
        </Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {m(FWAI_BOT_PERMISSION_COPY.once)}: {fwaiBotPermissionCopy.onceDetail(environment, m)}
      </Text>
      {planned.add !== null && !reachable ? (
        <Text className="text-xs text-warning-foreground">
          {fwaiBotPermissionCopy.ceilingUnreachable(environment, m)}
        </Text>
      ) : null}
      {planned.once.length > 0 && !reachable ? (
        <Text className="text-xs text-warning-foreground">
          {fwaiBotPermissionCopy.onceUnreachable(environment, m)}
        </Text>
      ) : null}
      {failure === null ? null : (
        <Text className="text-xs text-danger-foreground">
          {failure === "ceiling"
            ? fwaiBotPermissionCopy.ceilingFailed(environment, m)
            : failure === "once"
              ? fwaiBotPermissionCopy.onceFailed(environment, m)
              : fwaiBotPermissionCopy.onceUnreachable(environment, m)}
        </Text>
      )}
      {card.reason === undefined || card.reason.trim() === "" ? null : (
        <View className="gap-0.5 rounded-lg bg-subtle px-2 py-1.5">
          <Text className="text-xs text-foreground-muted">
            {m(FWAI_BOT_PERMISSION_COPY.reasonLabel)} · {m(FWAI_BOT_PERMISSION_COPY.reasonWarning)}
          </Text>
          <Text className="text-sm text-foreground">{card.reason}</Text>
        </View>
      )}
      <View className="gap-2 pt-0.5">
        <Button
          size="compact"
          tone="primary"
          fullWidth
          disabled={!canApprove}
          label={m(
            confirming === "always"
              ? FWAI_BOT_PERMISSION_COPY.confirmHighRisk
              : FWAI_BOT_PERMISSION_COPY.approve,
          )}
          onPress={() => approve("always")}
        />
        <Button
          size="compact"
          fullWidth
          disabled={!canApprove}
          label={m(
            confirming === "once"
              ? FWAI_BOT_PERMISSION_COPY.confirmHighRisk
              : FWAI_BOT_PERMISSION_COPY.once,
          )}
          onPress={() => approve("once")}
        />
        <Button
          size="compact"
          tone="danger"
          fullWidth
          disabled={busy}
          label={m(FWAI_BOT_PERMISSION_COPY.deny)}
          onPress={() => void send({ decision: "deny" })}
        />
        <Button
          size="compact"
          fullWidth
          disabled={busy}
          label={m(FWAI_BOT_PERMISSION_COPY.denySnooze)}
          onPress={() => void send({ decision: "deny_snooze" })}
        />
        <Button
          size="compact"
          tone="text"
          fullWidth
          disabled={busy}
          label={m(FWAI_BOT_PERMISSION_COPY.ignore)}
          onPress={() => void send({ decision: "ignore" })}
        />
      </View>
    </View>
  );
}

function PermissionCard(props: {
  readonly summary: ChatConversationSummary;
  readonly card: ChatBotPermissionRequest;
  readonly bots: ReadonlyArray<ChatBot>;
  readonly botCap: ChatBotGroupCap;
  readonly openDeliveryIds: ReadonlySet<string>;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const withdraw = useAtomCommand(chat.cancelBotPermission, { reportFailure: false });
  const { card } = props;
  const bot = props.bots.find((item) => item.id === card.botId);
  const access = chatGroupAccess(props.summary, selfId);
  const view = fwaiPermissionCardView(card, bot, selfId, access);
  if (view === null) return null;
  const outcome = fwaiPermissionCardOutcome(card, m);
  const canWithdraw = fwaiCanWithdrawPermissionCard(
    card,
    bot,
    selfId,
    access,
    props.openDeliveryIds,
  );
  return (
    <FwaiDecisionCard className="mt-1.5" testID={`fwai-permission-card-${card.id}`}>
      <FwaiDecisionTitle kind="permission" aside={card.conversationTitle}>
        {m(FWAI_BOT_PERMISSION_COPY.title)}
      </FwaiDecisionTitle>
      {outcome !== null ? (
        <Text className="text-xs text-foreground-muted">{outcome}</Text>
      ) : view === "owner" && bot !== undefined ? (
        <OwnerCard card={card} bot={bot} botCap={props.botCap} />
      ) : (
        <Text className="text-xs text-foreground-muted">{m(FWAI_BOT_PERMISSION_COPY.waiting)}</Text>
      )}
      {canWithdraw ? (
        <View className="flex-row">
          <Action
            label={m(FWAI_BOT_PERMISSION_COPY.cancel)}
            onPress={() =>
              void withdraw({ conversationId: card.conversationId, requestId: card.id }).then(
                reportChatResult,
              )
            }
          />
        </View>
      ) : null}
    </FwaiDecisionCard>
  );
}

/** Under an AI's reply: the permission cards its request asked for there. */
export function BotPermissionCards(props: {
  readonly summary: ChatConversationSummary;
  readonly seq: number;
}) {
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const cards = fwaiPermissionCardsUnder(group.permissionRequests, props.seq);
  if (cards.length === 0) return null;
  const open = new Set(group.deliveries.map((delivery) => delivery.id));
  return cards.map((card) => (
    <PermissionCard
      key={card.id}
      summary={props.summary}
      card={card}
      bots={group.bots}
      botCap={group.botCap}
      openDeliveryIds={open}
    />
  ));
}

/** In an AI's settings, for its owner: its waiting cards of every group, and pausing them. */
export function BotPermissionRequestsList(props: {
  readonly bot: ChatBot;
  readonly botCap: ChatBotGroupCap;
}) {
  const m = useMessages();
  const list = useAtomCommand(chat.botPermissionRequests, { reportFailure: false });
  const pause = useAtomCommand(chat.pauseBotPermissions, { reportFailure: false });
  const [view, setView] = useState<RelayChatBotPermissionRequestsResponse | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the relay's list once while the settings are open
  useEffect(() => {
    let live = true;
    void list().then((result) => {
      if (live && result._tag === "Success") setView(result.value);
    });
    return () => {
      live = false;
    };
  }, [list]);
  // The AI's waiting cards of every group it is in.
  const pending = fwaiPermissionCardsOfAi(view?.requests ?? [], props.bot).filter(
    (card) => card.state === "pending",
  );
  const silenced = view?.silenced.find((entry) => entry.botId === props.bot.id)?.count ?? 0;
  const paused = view?.pausedBotIds.includes(props.bot.id) === true;
  return (
    <View className="gap-2" testID="fwai-permission-requests">
      <Text textRole="footnote" className="px-2 font-t3-medium text-foreground-muted">
        {m(FWAI_BOT_PERMISSION_COPY.pending)}
      </Text>
      <ListSection>
        <ListToggleRow
          label={m(FWAI_BOT_PERMISSION_COPY.pause)}
          disabled={view === null}
          value={paused}
          onValueChange={(next) =>
            void pause({
              conversationId: props.bot.conversationId,
              botId: props.bot.id,
              paused: next,
            }).then((result) => {
              if (result._tag === "Success") setView(result.value);
              reportChatResult(result);
            })
          }
        />
      </ListSection>
      {silenced > 0 ? (
        <Text className="px-2 text-xs text-foreground-muted">
          {m(FWAI_BOT_PERMISSION_COPY.silenced)} {silenced}
        </Text>
      ) : null}
      {pending.length === 0 ? (
        <Text className="px-2 text-xs text-foreground-muted">
          {m(FWAI_BOT_PERMISSION_COPY.none)}
        </Text>
      ) : (
        pending.map((card) => (
          <FwaiDecisionCard key={card.id}>
            <FwaiDecisionTitle kind="permission" aside={card.conversationTitle}>
              {m(FWAI_BOT_PERMISSION_COPY.title)}
            </FwaiDecisionTitle>
            <OwnerCard
              card={card}
              bot={props.bot}
              // Another group's cap is checked again by the relay when the owner answers.
              botCap={card.conversationId === props.bot.conversationId ? props.botCap : null}
              onAnswered={setView}
            />
          </FwaiDecisionCard>
        ))
      )}
    </View>
  );
}
