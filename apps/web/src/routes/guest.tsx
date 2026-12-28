import { createFileRoute } from "@tanstack/react-router";

import { FwaiGuestPage } from "../fwai/FwaiGuestPage"; // fwai: guest page as one pane

export const Route = createFileRoute("/guest")({
  component: FwaiGuestPage, // fwai:
});
