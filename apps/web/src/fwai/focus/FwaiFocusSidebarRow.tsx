// fwai: Focus's entry above the sidebar's threads while its Labs switch is on. The count comes from
// thread shells alone; the row never reads request details.
import { useAtomValue } from "@effect/atom-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { FocusIcon } from "lucide-react";

import { Badge } from "../../components/ui/badge";
import { cn } from "../../lib/utils";
import { FOCUS_COPY } from "./focusCopy";
import { FOCUS_PATH, useFocusEnabled } from "./focusSetting";
import { focusBadgeCountAtom } from "./focusState";

export function FwaiFocusSidebarRow() {
  if (!useFocusEnabled()) return null;
  return <FocusRow />;
}

function FocusRow() {
  const m = useMessages();
  const navigate = useNavigate();
  const count = useAtomValue(focusBadgeCountAtom);
  const active = useLocation({ select: (location) => location.pathname === FOCUS_PATH });
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={() => void navigate({ to: FOCUS_PATH })}
      className={cn(
        "flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-md py-1 pr-2 pl-2.5 text-left text-sm text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        active && "bg-sidebar-row-hover",
      )}
    >
      <FocusIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{m(FOCUS_COPY.title)}</span>
      {count > 0 ? (
        <Badge size="sm" variant="info">
          {count}
        </Badge>
      ) : null}
    </button>
  );
}
