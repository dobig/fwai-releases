import { createFileRoute } from "@tanstack/react-router";

import { FwaiChatHomePage } from "../fwai/chat/FwaiChatPages";

export const Route = createFileRoute("/_chat/chat/")({
  component: FwaiChatHomePage,
});
