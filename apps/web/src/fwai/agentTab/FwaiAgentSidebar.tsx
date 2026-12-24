// fwai: the sidebar on the Agent side (dobig/fwai_code#757): a row back to the agent's window,
// the toggle, then the tasks it started, by what they need. Empty groups are left out.
import { useAtomValue } from "@effect/atom-react";
import type { AgentTaskRow } from "@t3tools/client-runtime/fwai/agent-tab/agentTab";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { AgentRequest } from "@t3tools/contracts";
import { Link, useLocation, useParams, useRouter } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { BotMessageSquareIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import {
  AgentRequestsCard,
  useAgentRequestsCardStore,
} from "../../components/personalAgent/AgentRequestsCard";
import { openPersonalAgent } from "../../components/personalAgent/openPersonalAgent";
import { ColleagueAvatar, useColleagueName } from "../../components/sharing/colleagues";
import { SidebarChromeFooter, SidebarChromeHeader } from "../../components/sidebar/SidebarChrome";
import {
  resolveThreadStatusPresentation,
  TopStatusIcon,
} from "../../components/sidebar/SidebarThreadRow";
import { CollapsibleSectionHeader } from "../../components/ui/collapsible-section-header";
import { SidebarContent, SidebarGroup, useSidebar } from "../../components/ui/sidebar";
import { resolveThreadRouteRef } from "../../threadRoutes";
import {
  ChatSidebarRowBody,
  ROW_LINK_CLASS,
  ROW_TIME_CLASS,
  TimeLabel,
} from "../chat/FwaiChatSidebarRow";
import { FwaiChatSidebarToggle } from "../chat/FwaiChatSidebarToggle";
import { AGENT_PATH } from "./agentHome";
import { AGENT_TAB_COPY } from "./agentTabCopy";
import { agentFixtureName } from "./agentTabFixture";
import { agentTab } from "./agentTabState";

const ROW_ACTIVE_CLASS =
  "bg-sidebar-row-active light:ring-1 light:ring-inset light:ring-sidebar-border/70";

export function FwaiAgentSidebar() {
  return (
    <>
      <SidebarChromeHeader isElectron={isElectron} />
      <SidebarContent
        className="min-h-full"
        fixedHeader={
          <SidebarGroup className="z-[1]">
            <AgentWindowRow />
            <FwaiChatSidebarToggle />
          </SidebarGroup>
        }
      >
        <AgentTaskList />
      </SidebarContent>
      <SidebarChromeFooter isElectron={isElectron} />
      {/* The turn-on page and an unreachable agent have no chat view to show requests in. */}
      {createPortal(<AgentRequestsCard threadRef={null} fallback />, document.body)}
    </>
  );
}

function useRouteThreadKey() {
  return useParams({
    strict: false,
    select: (params) => {
      const ref = resolveThreadRouteRef(params);
      return ref === null ? null : threadKey(ref);
    },
  });
}

/** One step back to the conversation from any task, in the search row's place on other sides. */
function AgentWindowRow() {
  const m = useMessages();
  const router = useRouter();
  const agent = useAtomValue(agentTab.windowRefAtom);
  const routeKey = useRouteThreadKey();
  const pathname = useLocation({ select: (location) => location.pathname });
  const active =
    agent === null ? pathname === AGENT_PATH : routeKey !== null && routeKey === threadKey(agent);
  const { closeMobileSidebar } = useCloseMobileSidebar();
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={() => {
        closeMobileSidebar();
        void openPersonalAgent(router);
      }}
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm font-medium text-sidebar-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        active ? ROW_ACTIVE_CLASS : "hover:bg-sidebar-row-hover",
      )}
    >
      <BotMessageSquareIcon aria-hidden className="size-4 shrink-0 text-(--sidebar-icon-color)" />
      <span className="min-w-0 flex-1 truncate">{m(AGENT_TAB_COPY.conversation)}</span>
    </button>
  );
}

function useCloseMobileSidebar() {
  const { isMobile, setOpenMobile } = useSidebar();
  return {
    closeMobileSidebar: () => {
      if (isMobile) setOpenMobile(false);
    },
  };
}

function AgentTaskList() {
  const m = useMessages();
  const agent = useAtomValue(agentTab.windowRefAtom);
  const groups = useAtomValue(agentTab.taskGroupsAtom);
  const routeKey = useRouteThreadKey();
  const empty =
    groups.waiting.length === 0 && groups.running.length === 0 && groups.done.length === 0;
  return (
    <SidebarGroup className="flex-1" data-fwai-agent-tasks="">
      {empty ? (
        agent === null ? null : (
          <p className="px-(--sidebar-row-content-inset) py-6 text-center text-xs text-sidebar-muted-foreground">
            {m(AGENT_TAB_COPY.noTasks)}
          </p>
        )
      ) : (
        <>
          <TaskGroup label={m(AGENT_TAB_COPY.waiting)} count={groups.waiting.length}>
            {groups.waiting.map((item) =>
              item.kind === "request" ? (
                <RequestRow key={`request:${item.request.id}`} request={item.request} />
              ) : (
                <TaskRow key={item.key} row={item} active={item.key === routeKey} />
              ),
            )}
          </TaskGroup>
          <TaskGroup label={m(AGENT_TAB_COPY.running)} count={groups.running.length}>
            {groups.running.map((row) => (
              <TaskRow key={row.key} row={row} active={row.key === routeKey} />
            ))}
          </TaskGroup>
          <TaskGroup label={m(AGENT_TAB_COPY.done)} count={groups.done.length}>
            {groups.done.map((row) => (
              <TaskRow key={row.key} row={row} active={row.key === routeKey} />
            ))}
          </TaskGroup>
        </>
      )}
    </SidebarGroup>
  );
}

function TaskGroup(props: {
  readonly label: string;
  readonly count: number;
  readonly children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(true);
  if (props.count === 0) return null;
  return (
    <section aria-label={props.label} className="mb-1">
      <div className="mx-0.5">
        <CollapsibleSectionHeader
          expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          accessory={<span className="font-normal tabular-nums">{props.count}</span>}
        >
          {props.label}
        </CollapsibleSectionHeader>
      </div>
      {expanded ? <ul className="flex flex-col">{props.children}</ul> : null}
    </section>
  );
}

function TaskRow(props: { readonly row: AgentTaskRow; readonly active: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { closeMobileSidebar } = useCloseMobileSidebar();
  const { row } = props;
  const presentation =
    row.status === "offline" || row.status === "connecting" || row.status === "reconnecting"
      ? { icon: "connection" as const, className: "text-muted-foreground" }
      : resolveThreadStatusPresentation(gt, {
          status: row.status,
          goal: false,
          woke: false,
          // A finished task shows its check, as an unseen result does in the thread list.
          unread: row.status === "ready",
        });
  const line = [row.projectTitle, row.offline ? m(AGENT_TAB_COPY.offline) : null]
    .filter((part) => part !== null)
    .join(" · ");
  return (
    <li className="group/chat-row relative list-none py-0.5">
      <Link
        to="/$environmentId/$threadId"
        params={{ environmentId: row.ref.environmentId, threadId: row.ref.threadId }}
        onClick={closeMobileSidebar}
        aria-current={props.active ? "page" : undefined}
        data-fwai-agent-task={row.key}
        className={cn(
          ROW_LINK_CLASS,
          props.active ? ROW_ACTIVE_CLASS : "hover:bg-sidebar-row-hover",
        )}
      >
        <ChatSidebarRowBody
          avatar={
            <span className="flex size-5 shrink-0 items-center justify-center">
              {presentation === null ? null : (
                <TopStatusIcon
                  icon={presentation.icon}
                  className={cn("size-4", presentation.className)}
                />
              )}
            </span>
          }
          title={row.title}
          trailing={
            <span className={ROW_TIME_CLASS}>
              <TimeLabel timestamp={row.at} />
            </span>
          }
          line={line === "" ? null : line}
        />
      </Link>
    </li>
  );
}

/** A colleague's /ask waiting for the owner: opens the agent's window with its requests card. */
function RequestRow(props: { readonly request: AgentRequest }) {
  const router = useRouter();
  const colleague = useColleagueName(props.request.from.accountId);
  const name =
    (import.meta.env.DEV ? agentFixtureName(props.request.from.accountId) : undefined) ?? colleague;
  const { closeMobileSidebar } = useCloseMobileSidebar();
  return (
    <li className="group/chat-row relative list-none py-0.5">
      <button
        type="button"
        data-fwai-agent-request={props.request.id}
        onClick={() => {
          closeMobileSidebar();
          const card = useAgentRequestsCardStore.getState();
          card.setTab("received");
          card.setOpen(true);
          void openPersonalAgent(router);
        }}
        className={cn(ROW_LINK_CLASS, "cursor-pointer hover:bg-sidebar-row-hover")}
      >
        <ChatSidebarRowBody
          avatar={<ColleagueAvatar userId={props.request.from.accountId} name={name} />}
          title={name}
          trailing={
            <span className={ROW_TIME_CLASS}>
              <TimeLabel timestamp={props.request.createdAt} />
            </span>
          }
          line={props.request.body}
        />
      </button>
    </li>
  );
}
