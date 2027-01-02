import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_BOT_COPY,
  CHAT_COPY,
  chatBotCopy,
  chatConversationTitle,
  chatCopy,
  chatFailureTextWithOrganization,
  chatInvitationOutcomeText,
  chatFilterPeople,
  CHAT_GROUP_LINK_EXPIRY_DAYS,
  CHAT_GROUP_LINK_USES,
  chatInviteCandidates,
  chatPersonLabel,
  chatPersonName,
  chatRoleText,
  chatToggleInvitee,
  chatActionEnd,
  RelayChatConversations,
  type ChatActionEnd,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  ChatConversationSummary,
  ChatInvitation,
  ChatInvitationOutcome,
  RelayChatInvitationPreview,
} from "@t3tools/contracts";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import { useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { CheckIcon, CopyIcon, InfoIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useEffectEvent, useState } from "react";

import { configuredHostedAppUrl } from "~/hostedPairing";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { formatChatTimestampTooltip } from "~/timestampFormat";
import { useClientSettings } from "~/hooks/useSettings";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Label } from "../../components/ui/label";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { Toggle, ToggleGroup } from "../../components/ui/toggle-group";
import {
  BotAvatar,
  ChatAvatar,
  ExternalBadge,
  GroupAvatar,
  reportChatResult,
  useChatSelfId,
  useCloseMobileSidebar,
  useColleagueList,
} from "./chatPeople";
import { chatOrganizationStore } from "./useChatExternalContext";

function failureText(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  m: ReturnType<typeof useMessages>,
) {
  return chatFailureTextWithOrganization(
    RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
    m,
    chatOrganizationStore(),
    "group",
  );
}

export function DialogShell(props: {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly onClose: () => void;
  readonly busy?: boolean;
  /** Out of the way while another flow runs over it; its content keeps its state. */
  readonly hidden?: boolean;
  /** True keeps the dialog open on this Escape, which a popup inside it took. */
  readonly escapeTaken?: () => boolean;
  readonly children?: ReactNode;
  readonly footer: ReactNode;
  /** Its width, `max-w-md` unless a form needs more. */
  readonly className?: string;
}) {
  return (
    <Dialog
      open={props.hidden !== true}
      onOpenChange={(open, eventDetails) => {
        if (open) return;
        if (eventDetails.reason === "escape-key" && props.escapeTaken?.()) {
          return eventDetails.cancel();
        }
        if (props.busy !== true) props.onClose();
      }}
    >
      <DialogPopup className={props.className ?? "max-w-md"}>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          {props.description !== undefined ? (
            <DialogDescription>{props.description}</DialogDescription>
          ) : null}
        </DialogHeader>
        {props.children !== undefined ? <DialogPanel>{props.children}</DialogPanel> : null}
        <DialogFooter>{props.footer}</DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Names a new group; once made, its page shows and the invite dialog opens there. */
export function NewGroupDialog(props: {
  readonly onClose: () => void;
  readonly onCreated: (conversationId: string) => void;
}) {
  const m = useMessages();
  const createGroup = useAtomCommand(chat.createGroup, { reportFailure: false });
  const navigate = useNavigate();
  const closeMobileSidebar = useCloseMobileSidebar();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const name = title.trim();
    if (name.length === 0 || busy) return;
    setBusy(true);
    const result = await createGroup(name);
    setBusy(false);
    if (result._tag === "Failure") {
      setError(await failureText(result, m));
      return;
    }
    props.onCreated(result.value.id);
    props.onClose();
    closeMobileSidebar();
    await navigate({ to: "/chat/$conversationId", params: { conversationId: result.value.id } });
  };
  return (
    <DialogShell
      title={m(CHAT_COPY.newGroup)}
      onClose={props.onClose}
      busy={busy}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.cancel)}
          </Button>
          <Button
            size="sm"
            disabled={busy || title.trim().length === 0}
            onClick={() => void submit()}
          >
            {m(busy ? CHAT_COPY.creatingGroup : CHAT_COPY.createGroup)}
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Label htmlFor="fwai-chat-group-name">{m(CHAT_COPY.groupName)}</Label>
        <Input
          id="fwai-chat-group-name"
          autoFocus
          maxLength={100}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
      </form>
    </DialogShell>
  );
}

export function RenameGroupDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const rename = useAtomCommand(chat.renameGroup, { reportFailure: false });
  const [title, setTitle] = useState(props.summary.title ?? "");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const name = title.trim();
    if (name.length === 0 || busy) return;
    if (name === props.summary.title) return props.onClose();
    setBusy(true);
    const result = await rename({ conversationId: props.summary.id, title: name });
    setBusy(false);
    reportChatResult(result);
    if (chatActionEnd(result) !== "failed") props.onClose();
  };
  return (
    <DialogShell
      title={m(CHAT_COPY.renameGroupTitle)}
      onClose={props.onClose}
      busy={busy}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.cancel)}
          </Button>
          <Button
            size="sm"
            disabled={busy || title.trim().length === 0}
            onClick={() => void submit()}
          >
            {m(CHAT_COPY.save)}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Input
          autoFocus
          aria-label={m(CHAT_COPY.groupName)}
          maxLength={100}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
      </form>
    </DialogShell>
  );
}

function OptionGroup<V extends number>(props: {
  readonly label: string;
  readonly options: ReadonlyArray<V>;
  readonly value: V;
  readonly onChange: (value: V) => void;
  readonly format: (value: V) => string;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-sm text-muted-foreground">{props.label}</span>
      <ToggleGroup
        aria-label={props.label}
        value={[String(props.value)]}
        onValueChange={(next) => {
          const picked = props.options.find((option) => String(option) === next[0]);
          if (picked !== undefined) props.onChange(picked);
        }}
      >
        {props.options.map((option) => (
          <Toggle key={option} value={String(option)}>
            {props.format(option)}
          </Toggle>
        ))}
      </ToggleGroup>
    </div>
  );
}

/**
 * A group's invite links (owners and admins): make one with a lifetime and a use count, copy it
 * while it shows (the relay never shows a token again), and revoke live ones.
 */
export function GroupLinkDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const createLink = useAtomCommand(chat.createGroupLink, { reportFailure: false });
  const revokeLink = useAtomCommand(chat.revokeGroupLink, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [days, setDays] = useState<(typeof CHAT_GROUP_LINK_EXPIRY_DAYS)[number]>(7);
  const [uses, setUses] = useState<(typeof CHAT_GROUP_LINK_USES)[number]>(10);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const title = chatConversationTitle(props.summary, selfId, m);
  const make = async () => {
    setBusy(true);
    setError(null);
    const result = await createLink({
      conversationId: props.summary.id,
      expiresInSeconds: days * 24 * 60 * 60,
      maxUses: uses,
    });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(await failureText(result, m));
      return;
    }
    setMade(chatInviteUrl(configuredHostedAppUrl(), result.value.token));
  };
  return (
    <DialogShell
      title={m(CHAT_COPY.groupLinkTitle)}
      description={chatCopy.groupLinkDetail(title, m)}
      onClose={props.onClose}
      footer={
        <Button size="sm" onClick={props.onClose}>
          {m(CHAT_COPY.done)}
        </Button>
      }
    >
      <div className="flex flex-col gap-3">
        {made !== null ? (
          <div className="flex flex-col gap-1.5" data-chat-group-link-made="">
            <div className="flex gap-2">
              <Input
                readOnly
                value={made}
                aria-label={m(CHAT_COPY.groupLinkTitle)}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button variant="outline" onClick={() => copyToClipboard(made, undefined)}>
                {isCopied ? <CheckIcon /> : <CopyIcon />}
                {m(isCopied ? CHAT_COPY.linkCopied : CHAT_COPY.copyLink)}
              </Button>
            </div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{m(CHAT_COPY.linkShownOnce)}</p>
              <Button size="xs" variant="ghost" onClick={() => setMade(null)}>
                {m(CHAT_COPY.newLink)}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <OptionGroup
              label={m(CHAT_COPY.linkExpiry)}
              options={CHAT_GROUP_LINK_EXPIRY_DAYS}
              value={days}
              onChange={setDays}
              format={(value) =>
                m(
                  value === 1
                    ? CHAT_COPY.oneDay
                    : value === 7
                      ? CHAT_COPY.sevenDays
                      : CHAT_COPY.thirtyDays,
                )
              }
            />
            <OptionGroup
              label={m(CHAT_COPY.linkUses)}
              options={CHAT_GROUP_LINK_USES}
              value={uses}
              onChange={setUses}
              format={(value) => chatCopy.usesOption(value, m)}
            />
            <Button size="sm" className="self-end" disabled={busy} onClick={() => void make()}>
              {busy ? <Spinner className="size-3.5" /> : null}
              {m(CHAT_COPY.makeLink)}
            </Button>
          </>
        )}
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <section className="flex flex-col gap-1 border-t border-border pt-3">
          <h3 className="text-xs font-medium text-muted-foreground">
            {m(CHAT_COPY.liveLinks)}
            {group.links.length > 0 ? ` · ${group.links.length}` : ""}
          </h3>
          {!group.loaded ? (
            <Spinner className="size-4" />
          ) : group.links.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m(CHAT_COPY.noLiveLinks)}</p>
          ) : (
            <ul className="flex flex-col">
              {group.links.map((link) => (
                <li
                  key={link.id}
                  className="flex items-center gap-2 py-1.5 text-sm"
                  data-chat-link={link.id}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate">
                      {chatPersonLabel(
                        { userId: link.createdBy, username: link.createdByUsername },
                        selfId,
                        m,
                      )}{" "}
                      · {chatCopy.linkUsage(link.useCount, link.maxUses, m)}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {chatCopy.linkExpires(
                        formatChatTimestampTooltip(link.expiresAt, timestampFormat, m),
                        m,
                      )}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() =>
                      void revokeLink({ conversationId: props.summary.id, inviteId: link.id }).then(
                        reportChatResult,
                      )
                    }
                  >
                    {m(CHAT_COPY.revoke)}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </DialogShell>
  );
}

/** Colleagues and external contacts not in the group, nor blocked, by name. */
function useInviteCandidates(summary: ChatConversationSummary) {
  const selfId = useChatSelfId();
  const colleagues = useColleagueList();
  const contacts = useAtomValue(chat.contactsValueAtom);
  const group = useAtomValue(chat.groupAtom(summary.id));
  const candidates = chatInviteCandidates({
    colleagues: colleagues.status === "ready" ? colleagues.members : [],
    contacts: contacts.contacts,
    selfId,
    members: summary.members,
    pending: group.invitations,
    unknownAccounts: contacts.unknownAccounts,
    blocked: new Set(contacts.blocks.map((block) => block.userId)),
  })
    .map((person) => ({ ...person, name: chatPersonName(person.username) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { candidates, loading: colleagues.status === "loading" || !contacts.loaded };
}

/**
 * Invites colleagues and contacts into a group; each confirms before joining. People who never
 * used fwai are greyed once the relay has said so; people already invited wait to accept.
 */
export function InviteContactsDialog(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const invite = useAtomCommand(chat.inviteContacts, { reportFailure: false });
  const { candidates, loading } = useInviteCandidates(props.summary);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<ReadonlyArray<ChatInvitationOutcome>>([]);
  const [error, setError] = useState<string | null>(null);
  const title = chatConversationTitle(props.summary, selfId, m);
  const shown = chatFilterPeople(candidates, query);
  const toggle = (userId: string) => setSelected((previous) => chatToggleInvitee(previous, userId));
  const submit = async () => {
    if (selected.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    const result = await invite({ conversationId: props.summary.id, userIds: [...selected] });
    setBusy(false);
    if (chatActionEnd(result) === "unknown") {
      reportChatResult(result);
      props.onClose();
      return;
    }
    if (result._tag === "Failure") {
      setError(await failureText(result, m));
      return;
    }
    const invited = result.value.filter((item) => item.outcome === "invited").length;
    // Someone not on fwai yet is greyed in the list with that reason; the list says it once.
    const notInvited = result.value.filter(
      (item) => item.outcome !== "invited" && item.outcome !== "unknown_account",
    );
    if (invited > 0)
      toastManager.add({ type: "success", title: chatCopy.invitedCount(invited, m) });
    setSelected(new Set());
    const unknown = result.value.some((item) => item.outcome === "unknown_account");
    if (notInvited.length === 0 && !unknown) return props.onClose();
    setRefused(notInvited);
  };
  const nameOf = (userId: string) =>
    candidates.find((person) => person.userId === userId)?.name ?? m(CHAT_COPY.unknownPerson);
  return (
    <DialogShell
      title={m(CHAT_COPY.inviteContactsTitle)}
      description={chatCopy.inviteContactsDetail(title, m)}
      onClose={props.onClose}
      busy={busy}
      footer={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.cancel)}
          </Button>
          <Button size="sm" disabled={busy || selected.size === 0} onClick={() => void submit()}>
            {chatCopy.inviteCount(selected.size, m)}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {candidates.length > 8 ? (
          <Input
            type="search"
            aria-label={m(CHAT_COPY.searchPeople)}
            placeholder={m(CHAT_COPY.searchPeople)}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        ) : null}
        {refused.length > 0 ? (
          <ul
            role="alert"
            className="flex flex-col gap-0.5 rounded-lg bg-destructive/8 px-3 py-2 text-sm"
          >
            {refused.map((item) => (
              <li key={item.userId}>
                {nameOf(item.userId)} · {chatInvitationOutcomeText(item.outcome, m)}
              </li>
            ))}
          </ul>
        ) : null}
        {error !== null ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        {loading && candidates.length === 0 ? (
          <Spinner className="size-4 self-center" />
        ) : candidates.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">
            {m(CHAT_COPY.noOneToInvite)}
          </p>
        ) : (
          <ul
            className="-mx-2 flex max-h-80 flex-col overflow-y-auto"
            aria-label={m(CHAT_COPY.inviteContactsTitle)}
          >
            {shown.map((person) => {
              const pending = person.status === "pending";
              const notOnFwai = person.status === "unknown";
              const disabled = pending || notOnFwai;
              const detail = notOnFwai
                ? m(CHAT_COPY.notOnFwai)
                : pending
                  ? m(CHAT_COPY.waitingToAccept)
                  : m(person.external ? CHAT_COPY.externalContact : CHAT_COPY.colleague);
              return (
                <li key={person.userId}>
                  <label
                    className={cn(
                      "flex items-center gap-3 rounded-lg px-2 py-1.5",
                      disabled ? "opacity-55" : "cursor-pointer hover:bg-accent",
                    )}
                    data-chat-candidate={person.userId}
                  >
                    <ChatAvatar userId={person.userId} name={person.name} size="md" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{person.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">{detail}</span>
                    </span>
                    {person.external ? <ExternalBadge /> : null}
                    <Checkbox
                      aria-label={person.name}
                      checked={pending || selected.has(person.userId)}
                      disabled={disabled}
                      onCheckedChange={() => toggle(person.userId)}
                    />
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </DialogShell>
  );
}

type PreviewState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly text: string }
  | { readonly status: "ready"; readonly preview: RelayChatInvitationPreview };

function PreviewMember(props: { readonly member: RelayChatInvitationPreview["members"][number] }) {
  const m = useMessages();
  const name = chatPersonName(props.member.username, m);
  return (
    <li className="flex items-center gap-2 py-1 text-sm">
      <ChatAvatar userId={props.member.userId} name={name} size="sm" />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {props.member.role !== "member" ? (
        <span className="text-xs text-muted-foreground">{chatRoleText(props.member.role, m)}</span>
      ) : null}
      {props.member.external ? <ExternalBadge /> : null}
    </li>
  );
}

/** Joins the group an invitation is for, or ignores it; the inviter is not told either way. */
export function useInvitationActions() {
  const m = useMessages();
  const accept = useAtomCommand(chat.acceptInvitation, { reportFailure: false });
  const decline = useAtomCommand(chat.declineInvitation, { reportFailure: false });
  const navigate = useNavigate();
  const closeMobileSidebar = useCloseMobileSidebar();
  return {
    join: async (invitation: ChatInvitation): Promise<ChatActionEnd> => {
      const result = await accept(invitation.id);
      const end = chatActionEnd(result);
      if (end === "unknown") reportChatResult(result);
      if (result._tag === "Failure") {
        if (end === "failed") {
          toastManager.add({
            type: "error",
            title: m(CHAT_COPY.actionFailed),
            description: await failureText(result, m),
          });
        }
        return end;
      }
      closeMobileSidebar();
      await navigate({ to: "/chat/$conversationId", params: { conversationId: result.value.id } });
      return end;
    },
    ignore: async (invitation: ChatInvitation): Promise<ChatActionEnd> => {
      const result = await decline(invitation.id);
      reportChatResult(result);
      if (result._tag === "Success") {
        toastManager.add({
          type: "info",
          title: chatCopy.ignoredInvitation(chatPersonName(invitation.inviterUsername, m), m),
        });
      }
      return chatActionEnd(result);
    },
  };
}

/** What joining means: members and their roles, outside members, and no earlier history. */
export function InvitationPreviewDialog(props: {
  readonly invitation: ChatInvitation;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const preview = useAtomCommand(chat.previewInvitation, { reportFailure: false });
  const actions = useInvitationActions();
  const [state, setState] = useState<PreviewState>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const load = useEffectEvent((isActive: () => boolean) => {
    void preview(props.invitation.id).then((result) => {
      if (!isActive()) return;
      setState(
        result._tag === "Success"
          ? { status: "ready", preview: result.value }
          : { status: "failed", text: m(CHAT_COPY.invitationGone) },
      );
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the invitation's group from the relay when the dialog opens
  useEffect(() => {
    let active = true;
    load(() => active);
    return () => {
      active = false;
    };
  }, []);
  const { invitation } = props;
  const title = invitation.title ?? m(CHAT_COPY.group);
  const act = async (action: (item: ChatInvitation) => Promise<ChatActionEnd>) => {
    setBusy(true);
    const end = await action(invitation);
    setBusy(false);
    if (end !== "failed") props.onClose();
  };
  return (
    <DialogShell
      title={
        <span className="flex items-center gap-2">
          <GroupAvatar conversationId={invitation.conversationId} title={title} />
          {title}
        </span>
      }
      description={chatCopy.invitedBy(chatPersonName(invitation.inviterUsername, m), m)}
      onClose={props.onClose}
      busy={busy}
      footer={
        <>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void act(actions.ignore)}
          >
            {m(CHAT_COPY.ignore)}
          </Button>
          <Button
            size="sm"
            disabled={busy || state.status === "failed"}
            onClick={() => void act(actions.join)}
          >
            {m(CHAT_COPY.joinGroup)}
          </Button>
        </>
      }
    >
      {state.status === "loading" ? (
        <Spinner className="size-4" />
      ) : state.status === "failed" ? (
        <p role="alert" className="text-sm text-muted-foreground">
          {state.text}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <section>
            <h3 className="mb-1 text-xs font-medium text-muted-foreground">
              {m(CHAT_COPY.members)} · {state.preview.members.length}
            </h3>
            <ul className="flex max-h-64 flex-col overflow-y-auto">
              {state.preview.members.map((member) => (
                <PreviewMember key={member.userId} member={member} />
              ))}
            </ul>
          </section>
          {(state.preview.bots ?? []).length > 0 ? (
            <section>
              <h3 className="mb-1 text-xs font-medium text-muted-foreground">
                {m(CHAT_BOT_COPY.ais)} · {state.preview.bots!.length}
              </h3>
              <ul className="flex flex-col">
                {state.preview.bots!.map((bot) => (
                  <li
                    key={`${bot.ownerUserId}:${bot.name}`}
                    className="flex items-center gap-2 py-1 text-sm"
                  >
                    <BotAvatar botId={`${bot.ownerUserId}:${bot.name}`} name={bot.name} size="sm" />
                    <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                    <span className="text-xs text-muted-foreground">
                      {chatBotCopy.ownersAi(chatPersonName(bot.ownerUsername, m), m)}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <p className="flex gap-2 rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
            <InfoIcon aria-hidden className="mt-px size-3.5 shrink-0" />
            <span>
              {m(CHAT_COPY.joinedNote)}
              {(state.preview.bots ?? []).length > 0 ? ` ${m(CHAT_BOT_COPY.joinAiNote)}` : ""}
              {state.preview.invitation.hasExternalMembers
                ? ` ${m(CHAT_COPY.externalMembersNote)}`
                : ""}
            </span>
          </p>
        </div>
      )}
    </DialogShell>
  );
}
