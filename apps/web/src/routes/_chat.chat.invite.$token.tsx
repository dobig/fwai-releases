import { createFileRoute } from "@tanstack/react-router";

import { FwaiChatInvitePage } from "../fwai/chat/FwaiChatPages";

function ChatInviteRoute() {
  const { token } = Route.useParams();
  return <FwaiChatInvitePage key={token} token={token} />;
}

export const Route = createFileRoute("/_chat/chat/invite/$token")({
  component: ChatInviteRoute,
});
