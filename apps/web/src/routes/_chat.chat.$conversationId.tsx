import { createFileRoute } from "@tanstack/react-router";

import { FwaiChatConversationPage } from "../fwai/chat/FwaiChatPages";

function ChatConversationRoute() {
  const { conversationId } = Route.useParams();
  return <FwaiChatConversationPage key={conversationId} conversationId={conversationId} />;
}

export const Route = createFileRoute("/_chat/chat/$conversationId")({
  component: ChatConversationRoute,
});
