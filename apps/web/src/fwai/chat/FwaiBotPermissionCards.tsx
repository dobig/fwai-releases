// fwai: a group AI's permission cards (the permissions design §7): under the AI's "I asked my
// owner" reply, whole for its owner, who answers here without opening the thread; a line for
// whoever asked and the group's admins, who may withdraw it. The owner's waiting cards of every
// group are listed in the AI's settings.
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
import { useMessages } from "gt-react";
import { KeyRoundIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { chat } from "~/state/chat";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Switch } from "../../components/ui/switch";
import { reportChatResult, useChatSelfId } from "./chatPeople";
import { useBotMachineAccess, useEnvironmentName, useMachineCeiling } from "./FwaiChatBotCeiling";
import { useChatGroupBots } from "./FwaiChatBots";

const NO_ITEMS: ReadonlyArray<ChatBotPermissionRequestItem> = [];

function OwnerCard(props: {
  readonly card: ChatBotPermissionRequest;
  readonly bot: ChatBot;
  /** The group's cap on its AIs; an item past it waits for an admin to widen it. */
  readonly botCap: ChatBotGroupCap;
  /** The owner's cards as the relay answered, for a list to show at once. */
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
  const above = (item: ChatBotPermissionRequestItem) =>
    fwaiPermissionAboveCeiling(item, machine.ceiling);
  const high = selected.some(fwaiPermissionIsHighRisk);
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
  return (
    <div className="flex flex-col gap-1.5" data-fwai-permission-card={card.id}>
      <span className="text-foreground">
        {fwaiBotPermissionCopy.asked(props.bot.name, live.map(nameOf).join(", "), m)}
      </span>
      {card.conversationTitle === undefined ? null : (
        <span className="text-muted-foreground">
          {fwaiBotPermissionCopy.inGroup(card.conversationTitle ?? "", m)}
        </span>
      )}
      {live.map((entry) =>
        entry.excerpt === undefined || entry.excerpt === "" ? null : (
          <blockquote
            key={entry.deliveryId}
            className="border-l-2 border-border pl-2 text-muted-foreground"
          >
            {live.length > 1 ? <span className="font-medium">{nameOf(entry)}: </span> : null}
            {entry.excerpt}
          </blockquote>
        ),
      )}
      <ul className="flex flex-col gap-1">
        {items.map((item) => {
          const pastGroupCap = fwaiPermissionAboveGroupCap(item.permission, props.botCap);
          const note = fwaiPermissionCeilingNote(item.permission, above(item), always);
          return (
            <li key={item.permission} className="flex items-start gap-2">
              <Checkbox
                checked={selected.includes(item.permission)}
                disabled={busy || pastGroupCap}
                onCheckedChange={(checked) => {
                  setConfirming(null);
                  setSelected((current) =>
                    checked
                      ? [...current, item.permission]
                      : current.filter((id) => id !== item.permission),
                  );
                }}
                aria-label={item.permission}
              />
              <span className="flex min-w-0 flex-col">
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-2xs">{item.permission}</span>
                  {fwaiPermissionIsHighRisk(item.permission) ? (
                    <Badge variant="warning" size="sm">
                      {m(FWAI_BOT_PERMISSION_COPY.highRisk)}
                    </Badge>
                  ) : null}
                </span>
                <span className="text-muted-foreground">
                  {fwaiPermissionText(item.permission, m)}
                </span>
                {item.resource === undefined ? null : (
                  <span className="font-mono text-2xs text-muted-foreground">{item.resource}</span>
                )}
                {note === null ? null : (
                  <span className="text-warning-foreground" data-fwai-permission-above-ceiling="">
                    {note === "adds"
                      ? fwaiBotPermissionCopy.aboveCeiling(environment, m)
                      : fwaiBotPermissionCopy.aboveCeilingOnce(environment, m)}
                  </span>
                )}
                {pastGroupCap ? (
                  <span className="text-warning-foreground">
                    {m(FWAI_BOT_PERMISSION_COPY.aboveGroupCap)}
                  </span>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
      {planned.add !== null && !reachable ? (
        <span className="text-warning-foreground">
          {fwaiBotPermissionCopy.ceilingUnreachable(environment, m)}
        </span>
      ) : null}
      {planned.once.length > 0 && !reachable ? (
        <span className="text-warning-foreground">
          {fwaiBotPermissionCopy.onceUnreachable(environment, m)}
        </span>
      ) : null}
      {card.reason === undefined || card.reason.trim() === "" ? null : (
        <div className="flex flex-col gap-0.5 rounded bg-muted/50 p-1.5">
          <span className="text-2xs text-muted-foreground">
            {m(FWAI_BOT_PERMISSION_COPY.reasonLabel)} · {m(FWAI_BOT_PERMISSION_COPY.reasonWarning)}
          </span>
          <span dir="auto" className="whitespace-pre-wrap">
            {card.reason}
          </span>
        </div>
      )}
      {high ? (
        <span className="text-muted-foreground">{m(FWAI_BOT_PERMISSION_COPY.alwaysHighRisk)}</span>
      ) : null}
      <span className="text-muted-foreground">
        {m(FWAI_BOT_PERMISSION_COPY.once)}: {fwaiBotPermissionCopy.onceDetail(environment, m)}
      </span>
      {failure === null ? null : (
        <span role="alert" className="text-destructive">
          {failure === "ceiling"
            ? fwaiBotPermissionCopy.ceilingFailed(environment, m)
            : failure === "once"
              ? fwaiBotPermissionCopy.onceFailed(environment, m)
              : fwaiBotPermissionCopy.onceUnreachable(environment, m)}
        </span>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="micro"
          disabled={busy || selected.length === 0 || (reachable && machine.ceiling === undefined)}
          onClick={() => approve("always")}
        >
          {m(
            confirming === "always"
              ? FWAI_BOT_PERMISSION_COPY.confirmHighRisk
              : FWAI_BOT_PERMISSION_COPY.approve,
          )}
        </Button>
        <Button
          size="micro"
          variant="outline"
          disabled={busy || selected.length === 0 || (reachable && machine.ceiling === undefined)}
          onClick={() => approve("once")}
        >
          {m(
            confirming === "once"
              ? FWAI_BOT_PERMISSION_COPY.confirmHighRisk
              : FWAI_BOT_PERMISSION_COPY.once,
          )}
        </Button>
        <Button
          size="micro"
          variant="outline"
          disabled={busy}
          onClick={() => void send({ decision: "deny" })}
        >
          {m(FWAI_BOT_PERMISSION_COPY.deny)}
        </Button>
        <Button
          size="micro"
          variant="ghost-muted"
          disabled={busy}
          onClick={() => void send({ decision: "deny_snooze" })}
        >
          {m(FWAI_BOT_PERMISSION_COPY.denySnooze)}
        </Button>
        <Button
          size="micro"
          variant="ghost-muted"
          disabled={busy}
          onClick={() => void send({ decision: "ignore" })}
        >
          {m(FWAI_BOT_PERMISSION_COPY.ignore)}
        </Button>
      </div>
    </div>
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
    <div className="mt-1.5 flex max-w-xl flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning/8 px-3 py-2 text-xs">
      <div className="flex items-center gap-1.5 font-medium text-foreground">
        <KeyRoundIcon aria-hidden className="size-3.5 text-warning-foreground" />
        <span>{m(FWAI_BOT_PERMISSION_COPY.title)}</span>
      </div>
      {outcome !== null ? (
        <span className="text-muted-foreground">{outcome}</span>
      ) : view === "owner" && bot !== undefined ? (
        <OwnerCard card={card} bot={bot} botCap={props.botCap} />
      ) : (
        <span className="text-muted-foreground">{m(FWAI_BOT_PERMISSION_COPY.waiting)}</span>
      )}
      {canWithdraw ? (
        <div>
          <Button
            size="micro"
            variant="ghost-muted"
            onClick={() =>
              void withdraw({ conversationId: card.conversationId, requestId: card.id }).then(
                reportChatResult,
              )
            }
          >
            {m(FWAI_BOT_PERMISSION_COPY.cancel)}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Under an AI's reply: the permission cards its request asked for there. */
export function BotPermissionCards(props: {
  readonly summary: ChatConversationSummary;
  readonly seq: number;
}) {
  const group = useChatGroupBots(props.summary);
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

/**
 * In an AI's settings, for its owner: its waiting cards of every group, what the card limit held
 * back, and the switch that pauses its requests.
 */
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
    <section className="flex flex-col gap-1.5 text-xs" data-fwai-permission-requests="">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">{m(FWAI_BOT_PERMISSION_COPY.pending)}</span>
        <label className="flex items-center gap-2 text-muted-foreground">
          {m(FWAI_BOT_PERMISSION_COPY.pause)}
          <Switch
            checked={paused}
            disabled={view === null}
            onCheckedChange={(next) =>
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
        </label>
      </div>
      {silenced > 0 ? (
        <span className="text-muted-foreground">
          {m(FWAI_BOT_PERMISSION_COPY.silenced)} {silenced}
        </span>
      ) : null}
      {pending.length === 0 ? (
        <span className="text-muted-foreground">{m(FWAI_BOT_PERMISSION_COPY.none)}</span>
      ) : (
        pending.map((card) => (
          <div key={card.id} className="rounded-lg border border-border px-3 py-2">
            <OwnerCard
              card={card}
              bot={props.bot}
              // Another group's cap is checked again by the relay when the owner answers.
              botCap={card.conversationId === props.bot.conversationId ? props.botCap : null}
              onAnswered={setView}
            />
          </div>
        ))
      )}
    </section>
  );
}
