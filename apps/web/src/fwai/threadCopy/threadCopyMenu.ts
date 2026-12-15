import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** "Copy to another environment…" in a thread's menu. */
export function fwaiCopyToEnvironmentItems(resolve: MessageResolver) {
  return [
    {
      id: "copy-to-environment" as const,
      label: resolve(msg("Copy to another environment…")),
      icon: "copy",
    },
  ];
}
