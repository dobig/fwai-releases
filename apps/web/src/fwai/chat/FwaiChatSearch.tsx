import { useAtom, useAtomValue } from "@effect/atom-react";
import {
  CHAT_COPY,
  CHAT_SEARCH_COPY,
  CHAT_SEARCH_DEBOUNCE_MS,
  chatConversationTitle,
  chatPersonName,
  chatFailureText,
  chatSearchSegments,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CHAT_SEARCH_QUERY_MAX_LENGTH,
  type ChatSearchHit,
  chatSearchQueryReady,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { TimeLabel } from "./FwaiChatSidebarRow";
import { formatChatTimestampTooltip } from "~/timestampFormat";
import { useProfessionalMode } from "../generalMode/professionalMode";
import { useClientSettings } from "~/hooks/useSettings";
import { Button } from "../../components/ui/button";
import { SidebarGroup, SidebarInput } from "../../components/ui/sidebar";
import { Spinner } from "../../components/ui/spinner";
import { useChatSelfId, useCloseMobileSidebar } from "./chatPeople";
import { chatJumpAtom, chatSearchFocusAtom, chatSidebarQueryAtom } from "./chatSearchState";

interface SearchState {
  /** The query and conversation these results are for. */
  readonly key: string;
  readonly hits: ReadonlyArray<ChatSearchHit>;
  readonly nextCursor: string | null;
  readonly status: "ready" | "failed";
  /** Why it failed: a search too broad to finish says so, anything else is one message. */
  readonly failure: RelayChatConversations.ChatFailure | null;
  readonly loadingMore: boolean;
}

/** Results for `query`, read once typing pauses; older pages on demand. */
function useChatSearch(query: string, conversationId: string | undefined) {
  const search = useAtomCommand(chat.search, { reportFailure: false });
  const q = query.trim();
  const ready = chatSearchQueryReady(q);
  const key = `${conversationId ?? ""}\u0000${q}`;
  const [state, setState] = useState<SearchState | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the relay once typing pauses; answers for an older query are dropped
  useEffect(() => {
    if (!ready) return;
    let active = true;
    const timer = setTimeout(() => {
      void search({ q, ...(conversationId === undefined ? {} : { conversationId }) }).then(
        (result) => {
          if (!active) return;
          setState(
            result._tag === "Success"
              ? {
                  key,
                  hits: result.value.hits,
                  nextCursor: result.value.nextCursor,
                  status: "ready",
                  failure: null,
                  loadingMore: false,
                }
              : {
                  key,
                  hits: [],
                  nextCursor: null,
                  status: "failed",
                  failure: RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
                  loadingMore: false,
                },
          );
        },
      );
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `key` covers the query and conversation
  }, [key, ready]);
  const current = ready && state?.key === key ? state : null;
  const loadMore = () => {
    if (current === null || current.nextCursor === null || current.loadingMore) return;
    setState({ ...current, loadingMore: true });
    void search({
      q,
      cursor: current.nextCursor,
      ...(conversationId === undefined ? {} : { conversationId }),
    }).then((result) => {
      setState((latest) => {
        if (latest?.key !== key) return latest;
        return result._tag === "Success"
          ? {
              ...latest,
              hits: [...latest.hits, ...result.value.hits],
              nextCursor: result.value.nextCursor,
              loadingMore: false,
            }
          : { ...latest, loadingMore: false };
      });
    });
  };
  return { ready, loading: ready && current === null, state: current, loadMore };
}

function Highlighted(props: { readonly text: string; readonly query: string }) {
  return chatSearchSegments(props.text, props.query).map((segment) =>
    segment.match ? (
      <mark key={segment.start} className="rounded-sm bg-warning/30 text-inherit">
        {segment.text}
      </mark>
    ) : (
      <span key={segment.start}>{segment.text}</span>
    ),
  );
}

function HitRow(props: {
  readonly hit: ChatSearchHit;
  readonly query: string;
  readonly showConversation: boolean;
  readonly onPick: (hit: ChatSearchHit) => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const summary = useAtomValue(chat.conversationAtom(props.hit.conversationId));
  const { hit } = props;
  const author =
    hit.authorKind === "user" && hit.authorId === selfId
      ? m(CHAT_COPY.you)
      : chatPersonName(hit.authorName, m);
  return (
    <li className="list-none">
      <button
        type="button"
        data-chat-search-hit={`${hit.conversationId}:${hit.seq}`}
        className="flex w-full flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none hover:bg-accent focus-visible:bg-accent"
        onClick={() => props.onPick(hit)}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-secondary-label">
          <span className="min-w-0 flex-1 truncate">
            {props.showConversation && summary !== null
              ? `${chatConversationTitle(summary, selfId, m)} · ${author}`
              : author}
          </span>
          <SharedTooltipTrigger
            label={formatChatTimestampTooltip(hit.createdAt, timestampFormat, m)}
            render={<time dateTime={hit.createdAt} className="shrink-0 tabular-nums" />}
          >
            <TimeLabel timestamp={hit.createdAt} />
          </SharedTooltipTrigger>
        </span>
        <span dir="auto" className="line-clamp-2 text-sm wrap-anywhere text-foreground">
          <Highlighted text={hit.snippet} query={props.query} />
        </span>
      </button>
    </li>
  );
}

/** Hits for a query, newest first; nothing until the query is long enough to search. */
function ChatSearchResults(props: {
  readonly query: string;
  readonly conversationId?: string;
  readonly onPick: (hit: ChatSearchHit) => void;
  readonly className?: string;
}) {
  const m = useMessages();
  const { ready, loading, state, loadMore } = useChatSearch(props.query, props.conversationId);
  if (!ready) return null;
  const note = (text: string) => (
    <p className="px-2 py-4 text-center text-xs text-muted-foreground">{text}</p>
  );
  return (
    <div className={props.className} aria-busy={loading} data-chat-search-results="">
      {loading ? (
        <div className="flex justify-center py-4">
          <Spinner className="size-4" />
        </div>
      ) : state?.status === "failed" ? (
        note(
          state.failure === "search_too_broad"
            ? chatFailureText(state.failure, m)
            : m(CHAT_SEARCH_COPY.searchFailed),
        )
      ) : state === null || state.hits.length === 0 ? (
        note(m(CHAT_SEARCH_COPY.noResults))
      ) : (
        <>
          <ul aria-label={m(CHAT_SEARCH_COPY.searchMessages)} className="flex flex-col gap-0.5">
            {state.hits.map((hit) => (
              <HitRow
                key={`${hit.conversationId}:${hit.seq}`}
                hit={hit}
                query={props.query}
                showConversation={props.conversationId === undefined}
                onPick={props.onPick}
              />
            ))}
          </ul>
          {state.nextCursor !== null ? (
            <Button
              size="xs"
              variant="ghost-muted"
              className="mx-auto mt-1 flex"
              disabled={state.loadingMore}
              onClick={loadMore}
            >
              {m(state.loadingMore ? CHAT_COPY.loading : CHAT_SEARCH_COPY.moreResults)}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Opens a hit: its conversation's page, which shows the message among its neighbours. */
function useOpenSearchHit() {
  const [, setJump] = useAtom(chatJumpAtom);
  const navigate = useNavigate();
  const reveal = useAtomCommand(chat.reveal, { reportFailure: false });
  return (hit: ChatSearchHit) => {
    // Search still finds hidden conversations; opening one puts it back on the list.
    void reveal(hit.conversationId);
    setJump({ conversationId: hit.conversationId, seq: hit.seq, at: Date.now() });
    void navigate({ to: "/chat/$conversationId", params: { conversationId: hit.conversationId } });
  };
}

/** The search field at the top of the Messages sidebar. */
/**
 * The Messages side's search row, laid out as the thread sidebar's (`SidebarThreadHeader`): the
 * field, then `actions` where the threads side has its project scope and New thread.
 */
export function FwaiChatSidebarSearch(props: { readonly actions?: ReactNode }) {
  const m = useMessages();
  const gt = useGT();
  const professionalMode = useProfessionalMode();
  const [query, setQuery] = useAtom(chatSidebarQueryAtom);
  const focusRequest = useAtomValue(chatSearchFocusAtom);
  const inputRef = useRef<HTMLInputElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the command palette asks for the field's focus
  useEffect(() => {
    if (focusRequest > 0) inputRef.current?.focus();
  }, [focusRequest]);
  return (
    <div className="flex items-center gap-1">
      <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-ring/70 focus-within:ring-inset hover:bg-sidebar-row-hover hover:text-sidebar-foreground">
        <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarInput
          ref={inputRef}
          nativeInput
          type="search"
          value={query}
          maxLength={CHAT_SEARCH_QUERY_MAX_LENGTH}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && query.length > 0) {
              event.preventDefault();
              setQuery("");
            }
          }}
          placeholder={
            professionalMode
              ? m(CHAT_SEARCH_COPY.searchMessages)
              : gt({ context: "search field placeholder" })`Search`
          }
          aria-label={m(CHAT_SEARCH_COPY.searchMessages)}
          className="min-w-0 flex-1"
        />
        {query.length > 0 ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={m(CHAT_COPY.clearSearch)}
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      {props.actions !== undefined ? (
        <div className="flex shrink-0 items-center">{props.actions}</div>
      ) : null}
    </div>
  );
}

/** While the sidebar's field holds a searchable query, hits from every conversation replace the list. */
export function FwaiChatSidebarResults(props: { readonly fallback: ReactNode }) {
  const query = useAtomValue(chatSidebarQueryAtom);
  const open = useOpenSearchHit();
  const closeMobileSidebar = useCloseMobileSidebar();
  if (!chatSearchQueryReady(query.trim())) return props.fallback;
  return (
    <SidebarGroup className="flex-1" data-fwai-chat-search="">
      <ChatSearchResults
        query={query}
        onPick={(hit) => {
          closeMobileSidebar();
          open(hit);
        }}
      />
    </SidebarGroup>
  );
}

/** The floating card for searching the open conversation, where the details card sits. */
export function ConversationSearchCard(props: {
  readonly conversationId: string;
  readonly onClose: () => void;
  readonly closeOnPick: boolean;
}) {
  const m = useMessages();
  const [query, setQuery] = useState("");
  const open = useOpenSearchHit();
  return (
    <aside
      aria-label={m(CHAT_SEARCH_COPY.searchConversation)}
      className="absolute top-0 right-3 z-20 flex max-h-[calc(100%-1rem)] w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-border bg-card/95 text-sm shadow-lg backdrop-blur-md lg:shadow-none"
    >
      <div className="flex items-center gap-2 border-b border-border p-2 ps-3">
        <SearchIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          type="text"
          role="searchbox"
          enterKeyHint="search"
          value={query}
          maxLength={CHAT_SEARCH_QUERY_MAX_LENGTH}
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              props.onClose();
            }
          }}
          placeholder={m(CHAT_SEARCH_COPY.searchConversation)}
          aria-label={m(CHAT_SEARCH_COPY.searchConversation)}
          className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
        />
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={m(CHAT_SEARCH_COPY.closeSearch)}
          onClick={props.onClose}
        >
          <XIcon />
        </Button>
      </div>
      <ChatSearchResults
        query={query}
        conversationId={props.conversationId}
        className={cn("min-h-0 overflow-y-auto p-1.5")}
        onPick={(hit) => {
          open(hit);
          if (props.closeOnPick) props.onClose();
        }}
      />
    </aside>
  );
}
