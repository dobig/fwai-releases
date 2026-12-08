import { createFileRoute } from "@tanstack/react-router";

import { FwaiChatContactsPage } from "../fwai/chat/FwaiChatPages";

export const Route = createFileRoute("/_chat/chat/contacts")({
  component: FwaiChatContactsPage,
});
