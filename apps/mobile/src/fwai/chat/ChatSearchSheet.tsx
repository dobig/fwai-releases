import { useAtom, useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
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
import { type ChatSearchHit, chatSearchQueryReady } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, type TextInputInstance, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ListSection } from "../../components/ui/ListSection";
import { RowPressable } from "../../components/ui/RowPressable";
import { SearchField } from "../../components/ui/SearchField";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { useChatSelfId } from "./chatPeople";
import { chatJumpAtom } from "./chatSearchState";
import { ChatSheet } from "./ChatSheet";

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
  return (
    <Text textRole="body" numberOfLines={2} className="text-foreground">
      {chatSearchSegments(props.text, props.query).map((segment) => (
        <Text
          key={segment.start}
          className={
            segment.match ? "bg-warning font-t3-medium text-foreground" : "text-foreground"
          }
        >
          {segment.text}
        </Text>
      ))}
    </Text>
  );
}

function HitRow(props: {
  readonly hit: ChatSearchHit;
  readonly query: string;
  readonly showConversation: boolean;
  readonly isLast: boolean;
  readonly onPick: (hit: ChatSearchHit) => void;
}) {
  const m = useMessages();
  const selfId = useChatSelfId();
  const { hit } = props;
  const summary = useAtomValue(chat.conversationAtom(hit.conversationId));
  const author =
    hit.authorKind === "user" && hit.authorId === selfId
      ? m(CHAT_COPY.you)
      : chatPersonName(hit.authorName, m);
  const heading =
    props.showConversation && summary !== null
      ? `${chatConversationTitle(summary, selfId, m)} · ${author}`
      : author;
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`${heading}, ${hit.snippet}`}
      onPress={() => props.onPick(hit)}
      className="gap-1 px-4 py-3"
    >
      <View className="flex-row items-baseline gap-2">
        <Text
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {heading}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted">
          <RelativeTime timestamp={hit.createdAt} />
        </Text>
      </View>
      <Highlighted text={hit.snippet} query={props.query} />
      {props.isLast ? null : <View className="absolute inset-x-4 bottom-0 h-px bg-border-subtle" />}
    </RowPressable>
  );
}

/**
 * `ChatSearch`: keyword search over every conversation, or the one `conversationId` names. A hit
 * opens its conversation at that message.
 */
export function ChatSearchSheet(
  props: StaticScreenProps<{ readonly conversationId?: string } | undefined>,
) {
  const m = useMessages();
  const navigation = useNavigation();
  const conversationId = props.route.params?.conversationId;
  const [query, setQuery] = useState("");
  const inputRef = useRef<TextInputInstance | null>(null);
  const [, setJump] = useAtom(chatJumpAtom);
  const { ready, loading, state, loadMore } = useChatSearch(query, conversationId);
  const title = m(
    conversationId === undefined
      ? CHAT_SEARCH_COPY.searchMessages
      : CHAT_SEARCH_COPY.searchConversation,
  );
  const reveal = useAtomCommand(chat.reveal, { reportFailure: false });
  const pick = (hit: ChatSearchHit) => {
    // Search still finds hidden conversations; opening one puts it back on the list.
    void reveal(hit.conversationId);
    setJump({ conversationId: hit.conversationId, seq: hit.seq, at: Date.now() });
    navigation.goBack();
    // From the Messages tab the conversation opens; from a conversation it is already behind.
    if (conversationId === undefined) {
      navigation.navigate("ChatConversation", { conversationId: hit.conversationId });
    }
  };
  const note = (text: string) => (
    <Text textRole="footnote" className="px-2 pt-4 text-center text-foreground-muted">
      {text}
    </Text>
  );
  return (
    <ChatSheet title={title} onClose={() => navigation.goBack()}>
      <View>
        <SearchField
          inputRef={inputRef}
          accessibilityLabel={title}
          clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
          placeholder={title}
          value={query}
          onChangeText={setQuery}
        />
      </View>
      {!ready ? null : loading ? (
        <ActivityIndicator className="pt-4" />
      ) : state?.status === "failed" ? (
        note(
          state.failure === "search_too_broad"
            ? chatFailureText(state.failure, m)
            : m(CHAT_SEARCH_COPY.searchFailed),
        )
      ) : state === null || state.hits.length === 0 ? (
        note(m(CHAT_SEARCH_COPY.noResults))
      ) : (
        <View className="gap-3">
          <ListSection>
            {state.hits.map((hit, index) => (
              <HitRow
                key={`${hit.conversationId}:${hit.seq}`}
                hit={hit}
                query={query}
                showConversation={conversationId === undefined}
                isLast={index === state.hits.length - 1}
                onPick={pick}
              />
            ))}
          </ListSection>
          {state.nextCursor !== null ? (
            <Button
              size="compact"
              label={m(CHAT_SEARCH_COPY.moreResults)}
              loading={state.loadingMore}
              disabled={state.loadingMore}
              onPress={loadMore}
            />
          ) : null}
        </View>
      )}
    </ChatSheet>
  );
}
