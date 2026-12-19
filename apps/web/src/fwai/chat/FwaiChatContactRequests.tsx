import {
  CHAT_CONTACT_REQUEST_COPY,
  CHAT_COPY,
  type ChatContactRequestAction,
  type ChatContactRequestCard,
  chatAddContactOutcomeText,
  chatAddContactSucceeded,
  chatContactRequestCopy,
  chatFailureTextWithOrganization,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { chatInviteUrl } from "@t3tools/shared/threadInvites";
import { useMessages } from "gt-react";
import { CheckIcon, EllipsisIcon, LinkIcon } from "lucide-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { configuredHostedAppUrl } from "~/hostedPairing";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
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
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../components/ui/menu";
import { toastManager } from "../../components/ui/toast";
import { ChatAvatar, reportChatResult } from "./chatPeople";
import { ChatSidebarRowBody } from "./FwaiChatSidebarRow";
import { chatOrganizationStore } from "./useChatExternalContext";

/** Set by the command palette: the contacts page opens "Add contact" once it shows. */
export const chatAddContactRequestedAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-add-contact-requested"),
);

export function requestAddContactDialog(): void {
  appAtomRegistry.set(
    chatAddContactRequestedAtom,
    appAtomRegistry.get(chatAddContactRequestedAtom) + 1,
  );
}

type AddResult = { readonly ok: boolean; readonly text: string };

type LinkState =
  | { readonly status: "idle" | "creating" | "copied" }
  | { readonly status: "failed"; readonly text: string };

/**
 * Makes a one-use add-contact link and copies it. A refusal, such as an organization that keeps
 * contacts inside it, turns the button off and says why.
 */
function CopyAddContactLinkButton() {
  const m = useMessages();
  const create = useAtomCommand(chat.createContactInvite, { reportFailure: false });
  const { copyToClipboard } = useCopyToClipboard();
  const [state, setState] = useState<LinkState>({ status: "idle" });
  const copy = async () => {
    setState({ status: "creating" });
    const result = await create(undefined);
    if (result._tag === "Failure") {
      setState({
        status: "failed",
        text: await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
          m,
          chatOrganizationStore(),
        ),
      });
      return;
    }
    copyToClipboard(chatInviteUrl(configuredHostedAppUrl(), result.value.token), undefined);
    setState({ status: "copied" });
  };
  return (
    <span className="me-auto flex min-w-0 flex-col items-start gap-1">
      <Button
        size="sm"
        variant="ghost"
        disabled={state.status === "creating" || state.status === "failed"}
        onClick={() => void copy()}
      >
        {state.status === "copied" ? <CheckIcon /> : <LinkIcon />}
        {m(state.status === "copied" ? CHAT_COPY.linkCopied : CHAT_COPY.copyAddContactLink)}
      </Button>
      {state.status === "failed" ? (
        <span role="alert" className="text-xs text-destructive">
          {state.text}
        </span>
      ) : null}
    </span>
  );
}

/** Asks someone found by exact username or email to be a contact; says what happened. */
export function AddContactDialog(props: {
  readonly onClose: () => void;
  readonly initialQuery?: string;
}) {
  const m = useMessages();
  const add = useAtomCommand(chat.addContact, { reportFailure: false });
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AddResult | null>(null);
  const submit = async () => {
    const trimmed = query.trim();
    if (trimmed.length === 0 || busy) return;
    setBusy(true);
    const answer = await add(trimmed);
    setBusy(false);
    if (answer._tag === "Failure") {
      setResult({
        ok: false,
        text: await chatFailureTextWithOrganization(
          RelayChatConversations.chatFailure(squashAtomCommandFailure(answer)),
          m,
          chatOrganizationStore(),
          "dm",
        ),
      });
      return;
    }
    const { outcome, person } = answer.value;
    setResult({
      ok: chatAddContactSucceeded(outcome),
      text: chatAddContactOutcomeText(outcome, person?.username ?? null, m),
    });
    if (outcome === "sent" || outcome === "contact_added") setQuery("");
  };
  return (
    <Dialog open onOpenChange={(open) => (open || busy ? undefined : props.onClose())}>
      <DialogPopup className="max-w-md" data-fwai-add-contact-dialog="">
        <DialogHeader>
          <DialogTitle>{m(CHAT_CONTACT_REQUEST_COPY.addContactTitle)}</DialogTitle>
          <DialogDescription>{m(CHAT_CONTACT_REQUEST_COPY.addContactDetail)}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <Input
              autoFocus
              value={query}
              placeholder={m(CHAT_CONTACT_REQUEST_COPY.query)}
              aria-label={m(CHAT_CONTACT_REQUEST_COPY.query)}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setResult(null);
              }}
            />
            <Button type="submit" disabled={busy || query.trim().length === 0}>
              {m(CHAT_CONTACT_REQUEST_COPY.sendRequest)}
            </Button>
          </form>
          {result !== null ? (
            <p
              role={result.ok ? "status" : "alert"}
              className={
                result.ok ? "mt-3 text-sm text-muted-foreground" : "mt-3 text-sm text-destructive"
              }
            >
              {result.text}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter className="sm:items-start">
          <CopyAddContactLinkButton />
          <Button size="sm" variant="outline" disabled={busy} onClick={props.onClose}>
            {m(CHAT_COPY.done)}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Accept, ignore, block or withdraw; ignoring and blocking say the sender is not told. */
function useContactRequestActions() {
  const m = useMessages();
  const accept = useAtomCommand(chat.acceptContactRequest, { reportFailure: false });
  const ignore = useAtomCommand(chat.ignoreContactRequest, { reportFailure: false });
  const block = useAtomCommand(chat.blockContactRequest, { reportFailure: false });
  const withdraw = useAtomCommand(chat.withdrawContactRequest, { reportFailure: false });
  return async (card: ChatContactRequestCard, action: ChatContactRequestAction) => {
    const run = { accept, ignore, block, withdraw }[action];
    const result = await run(card.id);
    if (result._tag === "Failure") {
      reportChatResult(result);
      return false;
    }
    const note =
      action === "accept"
        ? chatContactRequestCopy.accepted(card.name, m)
        : action === "ignore"
          ? chatContactRequestCopy.ignored(card.name, m)
          : action === "block"
            ? chatContactRequestCopy.blocked(card.name, m)
            : null;
    if (note !== null) toastManager.add({ type: "info", title: note });
    return true;
  };
}

/** Someone asking to be a contact, at the top of the messages list: accept, ignore, or block. */
export function ContactRequestRow(props: { readonly card: ChatContactRequestCard }) {
  const m = useMessages();
  const act = useContactRequestActions();
  const [busy, setBusy] = useState(false);
  const { card } = props;
  const run = (action: ChatContactRequestAction) => {
    setBusy(true);
    void act(card, action).then((done) => {
      if (!done) setBusy(false);
    });
  };
  return (
    <li
      className="list-none py-0.5"
      data-chat-contact-request-card={card.id}
      aria-label={`${m(CHAT_CONTACT_REQUEST_COPY.contactRequest)}: ${card.name}`}
    >
      <div className="flex flex-col gap-1.5 rounded-md px-2.5 py-1.5">
        <div className="flex items-center gap-2.5">
          <ChatSidebarRowBody
            avatar={<ChatAvatar userId={card.userId} name={card.name} size="row" />}
            title={card.name}
            strong
            line={card.detail}
          />
        </div>
        <div className="ms-10.5 flex items-center gap-1.5">
          <Button size="xs" disabled={busy} onClick={() => run("accept")}>
            {m(CHAT_CONTACT_REQUEST_COPY.accept)}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => run("ignore")}>
            {m(CHAT_CONTACT_REQUEST_COPY.ignore)}
          </Button>
          <Menu>
            <MenuTrigger
              aria-label={m(CHAT_CONTACT_REQUEST_COPY.moreActions)}
              disabled={busy}
              render={<Button size="icon-xs" variant="ghost-muted" className="ms-auto" />}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup side="bottom" align="end">
              <MenuItem variant="destructive" onClick={() => run("block")}>
                {m(CHAT_CONTACT_REQUEST_COPY.block)}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
    </li>
  );
}

/** The person's own requests still waiting, with withdraw, for the contacts page. */
export function SentContactRequestRow(props: { readonly card: ChatContactRequestCard }) {
  const m = useMessages();
  const act = useContactRequestActions();
  const [busy, setBusy] = useState(false);
  const { card } = props;
  return (
    <li
      className="flex items-center gap-3 rounded-lg px-2.5 py-2 hover:bg-accent"
      data-chat-sent-contact-request={card.id}
    >
      <ChatAvatar userId={card.userId} name={card.name} size="md" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">{card.name}</div>
        <div className="truncate text-xs text-muted-foreground">{card.detail}</div>
      </div>
      <Button
        size="xs"
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void act(card, "withdraw").then((done) => {
            if (!done) setBusy(false);
          });
        }}
      >
        {m(CHAT_CONTACT_REQUEST_COPY.withdraw)}
      </Button>
    </li>
  );
}
