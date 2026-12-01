import { createFileRoute } from "@tanstack/react-router";

// fwai: thread sharing moved to /settings/access; the settings route redirects old links.
export const Route = createFileRoute("/_chat/settings/sharing")({});
