// fwai: a thread's closed side chats in the right panel, general mode's way back to them: it has no
// thread details, which list them in professional mode (dobig/fwai_code#844).
import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { sortGroupBotThreads } from "@t3tools/client-runtime/state/chat";
import {
  arrayElementsEqual,
  parseThreadKey,
  threadKey,
} from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { MessagesSquare } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId } from "react";

import { RelativeTime } from "../../components/RelativeTime";
import type { RightPanelTabsProps } from "../../components/RightPanelTabs";
import { MenuGroup, MenuGroupLabel, MenuItem, MenuSeparator } from "../../components/ui/menu";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { environmentThreadShells } from "../../state/threads";
import { textDirection } from "../../textDirection";
import { shownSideChatTitle } from "../storedNames";
import { useProfessionalMode } from "./professionalMode";

type Panel = Pick<RightPanelTabsProps, "selectionScope" | "surfaces">;

/**
 * The latest active first. The shell stream leaves out no side chat, so this needs no other read.
 * `sideChatsAtom` keeps its array while only times change, so each row follows its own shell.
 */
const sideChatsByActivityAtom = Atom.family((parentKey: string) => {
  const parent = parseThreadKey(parentKey);
  return Atom.make((get) => {
    const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
    return sortGroupBotThreads(
      get(environmentThreadShells.sideChatsAtom(parent)).flatMap((chat) => {
        const ref = scopeThreadRef(chat.environmentId, chat.id);
        return chat.archivedAt !== null || hidden.has(threadKey(ref))
          ? []
          : [get(environmentThreadShells.quietThreadShellAtom(ref)) ?? chat];
      }),
    );
  }).pipe(
    Atom.withEquality(arrayElementsEqual<EnvironmentThreadShell>),
    Atom.withLabel(`fwai-side-chats-by-activity:${parentKey}`),
  );
});

/** The thread whose side chats the panel lists. Only a chat's panel has a scope, its thread's key. */
function usePanelThread({ selectionScope }: Panel): ScopedThreadRef | null {
  const professionalMode = useProfessionalMode();
  // A thread pop-out shows one conversation, so its panel takes no side chat.
  const poppedOut = useOwnerWindow() !== window;
  if (professionalMode || poppedOut || !selectionScope) return null;
  return parseScopedThreadKey(selectionScope);
}

function useClosedSideChats(parent: ScopedThreadRef, surfaces: Panel["surfaces"]) {
  const m = useMessages();
  const chats = useAtomValue(sideChatsByActivityAtom(threadKey(parent)));
  const open = new Set<string>(
    surfaces.flatMap((surface) => (surface.kind === "thread" ? [surface.threadId] : [])),
  );
  return chats
    .filter((chat) => !open.has(chat.id))
    .map((chat) => ({
      id: chat.id,
      title: shownSideChatTitle(chat.title, m),
      activeAt: resolveThreadActivityTimestamp(chat),
      reopen: () => useRightPanelStore.getState().openThread(parent, chat.id),
    }));
}

function Title(props: { readonly className: string; readonly children: string }): ReactNode {
  return (
    <span className={props.className} dir={textDirection(props.children)}>
      {props.children}
    </span>
  );
}

/** Up and down move between the rows; the launcher would move its own highlight above instead. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey || !event.key.startsWith("Arrow")) return;
  event.stopPropagation();
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step === 0) return;
  event.preventDefault();
  const rows = [...event.currentTarget.querySelectorAll("button")];
  const at = rows.findIndex((row) => row === event.target);
  rows[(at + step + rows.length) % rows.length]?.focus();
}

/** Below the launcher's actions, while the panel has no tab. */
export function PastSideChatsList({ panel }: { readonly panel: Panel }) {
  const parent = usePanelThread(panel);
  return parent && <LauncherList parent={parent} surfaces={panel.surfaces} />;
}

function LauncherList(props: {
  readonly parent: ScopedThreadRef;
  readonly surfaces: Panel["surfaces"];
}) {
  const gt = useGT();
  const headingId = useId();
  const chats = useClosedSideChats(props.parent, props.surfaces);
  if (chats.length === 0) return null;
  return (
    <section
      aria-labelledby={headingId}
      className="mt-5 border-border border-t pt-4"
      onKeyDown={moveBetweenRows}
    >
      <h4 id={headingId} className="mb-1.5 px-2.5 font-medium text-muted-foreground text-xs">
        {gt`Past side chats`}
      </h4>
      {/* The launcher centres its content, which would put the top of a taller list out of reach. */}
      <div className="flex max-h-[clamp(4rem,100dvh-24rem,20rem)] flex-col gap-0.5 overflow-y-auto">
        {chats.map((chat) => (
          <button
            key={chat.id}
            type="button"
            onClick={chat.reopen}
            className="flex h-8 w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-(--control-radius) px-2.5 text-left text-sm transition-colors hover:bg-accent/60"
          >
            <MessagesSquare className="size-4 shrink-0" />
            <Title className="min-w-0 flex-1 truncate">{chat.title}</Title>
            {chat.activeAt === null ? null : (
              <span className="shrink-0 text-muted-foreground text-xs">
                <RelativeTime timestamp={chat.activeAt} />
              </span>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}

/** The last group of the + menu, while the panel has tabs. */
export function PastSideChatsMenu({ panel }: { readonly panel: Panel }) {
  const parent = usePanelThread(panel);
  return parent && <MenuList parent={parent} surfaces={panel.surfaces} />;
}

function MenuList(props: {
  readonly parent: ScopedThreadRef;
  readonly surfaces: Panel["surfaces"];
}) {
  const gt = useGT();
  const chats = useClosedSideChats(props.parent, props.surfaces);
  if (chats.length === 0) return null;
  return (
    <>
      <MenuSeparator />
      <MenuGroup>
        <MenuGroupLabel>{gt`Past side chats`}</MenuGroupLabel>
        {chats.map((chat) => (
          <MenuItem key={chat.id} onClick={chat.reopen}>
            <MessagesSquare />
            <Title className="min-w-0 max-w-56 truncate">{chat.title}</Title>
          </MenuItem>
        ))}
      </MenuGroup>
    </>
  );
}
