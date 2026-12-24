import { useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  chatActiveMembers,
  chatCanRevokeInvitation,
  chatConversationTitle,
  chatCopy,
  type ChatGroupAccess,
  chatGroupAccess,
  chatGroupAllows,
  chatMemberActions,
  chatPersonName,
  chatRoleText,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import type {
  ChatConversationSummary,
  ChatGroupPermission,
  ChatParticipant,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";
import {
  EllipsisIcon,
  LinkIcon,
  LogOutIcon,
  PencilIcon,
  Trash2Icon,
  UserPlusIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import {
  ChatAvatar,
  ExternalBadge,
  GroupAvatar,
  reportChatResult,
  useChatSelfId,
  useExternalCheck,
} from "./chatPeople";
import { ChatConfirmDialog } from "./FwaiChatDialogs";
import { GroupLinkDialog, RenameGroupDialog } from "./FwaiChatGroupDialogs";
import { BotCapSection } from "./FwaiChatBotCap";
import { GroupBotSections } from "./FwaiChatBots";
import { MuteRow } from "./FwaiChatMuteRow";

/** Past this many members the card shows the first ones and a button for the rest. */
const MEMBERS_SHOWN = 10;

type Confirm =
  | { readonly kind: "leave" }
  | { readonly kind: "dissolve" }
  | { readonly kind: "remove"; readonly member: ChatParticipant }
  | { readonly kind: "transfer"; readonly member: ChatParticipant };

function MemberRow(props: {
  readonly summary: ChatConversationSummary;
  readonly member: ChatParticipant;
  readonly selfId: string | null;
  readonly access: ChatGroupAccess;
  readonly isExternal: (userId: string) => boolean | undefined;
  readonly onConfirm: (confirm: Confirm) => void;
}) {
  const m = useMessages();
  const setRole = useAtomCommand(chat.setMemberRole, { reportFailure: false });
  const { member } = props;
  const name = chatPersonName(member.username, m);
  const self = member.userId === props.selfId;
  const external = !self && props.isExternal(member.userId) === true;
  const roleText = member.role === "member" ? null : chatRoleText(member.role, m);
  const allowed = self ? [] : chatMemberActions(props.access, member, props.summary.canSend);
  const actions = {
    setRole: allowed.includes("makeAdmin") || allowed.includes("makeMember"),
    transfer: allowed.includes("makeOwner"),
    remove: allowed.includes("remove"),
  };
  const any = allowed.length > 0;
  return (
    <li
      className="group/chat-member flex items-center gap-2 px-1.5 py-1"
      data-chat-member={member.userId}
    >
      <ChatAvatar userId={member.userId} name={name} size="sm" />
      <span className="min-w-0 flex-1 truncate">
        {name}
        {self ? <span className="text-muted-foreground"> ({m(CHAT_COPY.you)})</span> : null}
      </span>
      {external ? <ExternalBadge /> : null}
      {roleText !== null ? <span className="text-xs text-muted-foreground">{roleText}</span> : null}
      {any ? (
        <Menu>
          <span className="flex opacity-0 group-focus-within/chat-member:opacity-100 group-any-hover/chat-member:opacity-100 has-data-popup-open:opacity-100 pointer-coarse:opacity-100">
            <MenuTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={`${m(CHAT_COPY.memberActions)}: ${name}`}
                />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
          </span>
          <MenuPopup side="bottom" align="end">
            {actions.setRole ? (
              <MenuItem
                onClick={() =>
                  void setRole({
                    conversationId: props.summary.id,
                    userId: member.userId,
                    role: member.role === "admin" ? "member" : "admin",
                  }).then(reportChatResult)
                }
              >
                {m(member.role === "admin" ? CHAT_COPY.makeMember : CHAT_COPY.makeAdmin)}
              </MenuItem>
            ) : null}
            {actions.transfer ? (
              <MenuItem onClick={() => props.onConfirm({ kind: "transfer", member })}>
                {m(CHAT_COPY.makeOwner)}
              </MenuItem>
            ) : null}
            {actions.remove ? (
              <>
                {actions.setRole || actions.transfer ? <MenuSeparator /> : null}
                <MenuItem
                  variant="destructive"
                  onClick={() => props.onConfirm({ kind: "remove", member })}
                >
                  {m(CHAT_COPY.removeFromGroup)}
                </MenuItem>
              </>
            ) : null}
          </MenuPopup>
        </Menu>
      ) : null}
    </li>
  );
}

/** Invitations still waiting, with Revoke for whoever may take them back. */
function WaitingInvitations(props: {
  readonly summary: ChatConversationSummary;
  readonly selfId: string | null;
  readonly access: ChatGroupAccess;
}) {
  const m = useMessages();
  const group = useAtomValue(chat.groupAtom(props.summary.id));
  const revoke = useAtomCommand(chat.revokeInvitation, { reportFailure: false });
  if (group.invitations.length === 0) return null;
  return (
    <section className="border-t border-border p-1.5">
      <h3 className="px-1.5 py-1 text-xs font-medium text-muted-foreground">
        {m(CHAT_COPY.waitingToAccept)} · {group.invitations.length}
      </h3>
      <ul className="flex flex-col">
        {group.invitations.map((invitation) => {
          const name = chatPersonName(invitation.inviteeUsername, m);
          return (
            <li
              key={invitation.id}
              className="flex items-center gap-2 px-1.5 py-1"
              data-chat-invitation={invitation.id}
            >
              <ChatAvatar
                userId={invitation.inviteeUserId}
                name={name}
                size="sm"
                className="opacity-60"
              />
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{name}</span>
              {chatCanRevokeInvitation(invitation, props.access, props.selfId) ? (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  onClick={() =>
                    void revoke({
                      conversationId: props.summary.id,
                      invitationId: invitation.id,
                    }).then(reportChatResult)
                  }
                >
                  {m(CHAT_COPY.revoke)}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The group's floating details card: members and their roles, waiting invitations, invite by
 * contact or link, and leave or dissolve. Read-only groups show their members only.
 */
export function GroupDetailsCard(props: {
  readonly summary: ChatConversationSummary;
  readonly onClose: () => void;
  readonly onInvite: () => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const { summary } = props;
  const leave = useAtomCommand(chat.leaveGroup, { reportFailure: false });
  const dissolve = useAtomCommand(chat.dissolveGroup, { reportFailure: false });
  const removeMember = useAtomCommand(chat.removeMember, { reportFailure: false });
  const transfer = useAtomCommand(chat.transferGroup, { reportFailure: false });
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [dialog, setDialog] = useState<"link" | "rename" | null>(null);
  const title = chatConversationTitle(summary, selfId, m);
  const isExternal = useExternalCheck();
  const [showAll, setShowAll] = useState(false);
  const active = chatActiveMembers(summary);
  const member = summary.state === "active" && summary.readonlyReason !== "dissolved";
  // A dissolved group keeps everyone's last role, but nobody can act in it any more.
  const access: ChatGroupAccess = member ? chatGroupAccess(summary, selfId) : { role: null };
  const manage = (permission: ChatGroupPermission) =>
    RelayChatConversations.chatCanManage(summary, selfId, permission);
  // The relay refuses invitations, renames, role changes and links in a group the caller cannot
  // send in; removing, handing over, leaving and dissolving still work.
  const grow = member && summary.canSend;
  const order = { owner: 0, admin: 1, member: 2 } as const;
  const sorted = [...active].sort(
    (a, b) =>
      order[a.role] - order[b.role] ||
      chatPersonName(a.username).localeCompare(chatPersonName(b.username)),
  );
  return (
    <aside
      aria-label={m(CHAT_COPY.groupInfo)}
      className="absolute top-0 right-3 z-20 flex max-h-[calc(100%-1rem)] w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-border bg-card/95 text-sm shadow-lg backdrop-blur-md lg:shadow-none"
    >
      <div className="flex items-center gap-2.5 p-3">
        <GroupAvatar conversationId={summary.id} title={title} size="lg" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium">{title}</div>
          <div className="truncate text-xs text-muted-foreground">
            {chatCopy.memberCount(active.length, m)}
          </div>
        </div>
        {manage("chat.groups.update") && grow ? (
          <SharedTooltipTrigger
            label={m(CHAT_COPY.rename)}
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={m(CHAT_COPY.rename)}
                onClick={() => setDialog("rename")}
              />
            }
          >
            <PencilIcon />
          </SharedTooltipTrigger>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={m(CHAT_COPY.closeDetails)}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </div>
      <div className="min-h-0 overflow-y-auto">
        <section className="border-t border-border p-1.5">
          <MuteRow summary={summary} />
        </section>
        <section className="border-t border-border p-1.5">
          <h3 className="px-1.5 py-1 text-xs font-medium text-muted-foreground">
            {m(CHAT_COPY.members)} · {active.length}
          </h3>
          <ul className="flex flex-col">
            {(showAll ? sorted : sorted.slice(0, MEMBERS_SHOWN)).map((person) => (
              <MemberRow
                key={person.userId}
                summary={summary}
                member={person}
                selfId={selfId}
                access={access}
                isExternal={isExternal}
                onConfirm={setConfirm}
              />
            ))}
          </ul>
          {sorted.length > MEMBERS_SHOWN ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="ms-1"
              onClick={() => setShowAll(!showAll)}
            >
              {m(showAll ? CHAT_COPY.showFewerMembers : CHAT_COPY.showAllMembers)}
            </Button>
          ) : null}
        </section>
        <GroupBotSections summary={summary} member={member} canSend={summary.canSend} />
        <BotCapSection summary={summary} member={member} />
        {member ? <WaitingInvitations summary={summary} selfId={selfId} access={access} /> : null}
        {member ? (
          <div className="flex flex-col border-t border-border p-1.5">
            {grow && chatGroupAllows(access, "chat.members.invite") ? (
              <Button variant="ghost" className="justify-start" onClick={props.onInvite}>
                <UserPlusIcon />
                {m(CHAT_COPY.inviteContacts)}
              </Button>
            ) : null}
            {manage("chat.links.manage") && grow ? (
              <Button variant="ghost" className="justify-start" onClick={() => setDialog("link")}>
                <LinkIcon />
                {m(CHAT_COPY.inviteLink)}
              </Button>
            ) : null}
            {access.role !== null && access.role !== "owner" ? (
              <Button
                variant="ghost-destructive"
                className="justify-start"
                onClick={() => setConfirm({ kind: "leave" })}
              >
                <LogOutIcon />
                {m(CHAT_COPY.leaveGroup)}
              </Button>
            ) : null}
            {chatGroupAllows(access, "chat.groups.delete") ? (
              <Button
                variant="ghost-destructive"
                className="justify-start"
                onClick={() => setConfirm({ kind: "dissolve" })}
              >
                <Trash2Icon />
                {m(CHAT_COPY.dissolveGroup)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {confirm?.kind === "leave" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.leaveConfirmTitle)}
          detail={m(CHAT_COPY.leaveConfirmDetail)}
          confirmLabel={m(CHAT_COPY.leaveGroup)}
          onConfirm={() => leave(summary.id).then(reportChatResult)}
          onClose={() => setConfirm(null)}
        />
      ) : confirm?.kind === "dissolve" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.dissolveConfirmTitle)}
          detail={m(CHAT_COPY.dissolveConfirmDetail)}
          confirmLabel={m(CHAT_COPY.dissolveGroup)}
          onConfirm={() => dissolve(summary.id).then(reportChatResult)}
          onClose={() => setConfirm(null)}
        />
      ) : confirm?.kind === "remove" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.removeMemberConfirmTitle)}
          detail={`${chatPersonName(confirm.member.username, m)} · ${m(CHAT_COPY.removeMemberConfirmDetail)}`}
          confirmLabel={m(CHAT_COPY.removeFromGroup)}
          onConfirm={() =>
            removeMember({ conversationId: summary.id, userId: confirm.member.userId }).then(
              reportChatResult,
            )
          }
          onClose={() => setConfirm(null)}
        />
      ) : confirm?.kind === "transfer" ? (
        <ChatConfirmDialog
          title={m(CHAT_COPY.transferConfirmTitle)}
          detail={`${chatPersonName(confirm.member.username, m)} · ${m(CHAT_COPY.transferConfirmDetail)}`}
          confirmLabel={m(CHAT_COPY.makeOwner)}
          onConfirm={() =>
            transfer({ conversationId: summary.id, userId: confirm.member.userId }).then(
              reportChatResult,
            )
          }
          onClose={() => setConfirm(null)}
        />
      ) : null}
      {dialog === "link" ? (
        <GroupLinkDialog summary={summary} onClose={() => setDialog(null)} />
      ) : dialog === "rename" ? (
        <RenameGroupDialog summary={summary} onClose={() => setDialog(null)} />
      ) : null}
    </aside>
  );
}
