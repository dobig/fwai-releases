import { createFileRoute } from "@tanstack/react-router";

import { FwaiFocusRoute } from "../fwai/focus/FwaiFocusPage";

export const Route = createFileRoute("/_chat/focus")({
  component: FwaiFocusRoute,
});
