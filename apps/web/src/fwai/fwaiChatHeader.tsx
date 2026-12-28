import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import { type RefObject, useState } from "react";

import {
  type FwaiGatewayThreadRoute,
  FwaiGatewayThreadRouteTag,
} from "../components/chat/FwaiGatewayThreadRouteTag";
import {
  LinkGroupsHeaderChip,
  ThreadLinkGroupsSection,
} from "../components/chat/LinkGroupsControls";
import { type ThreadFwaiGateway, ThreadQuotaPicker } from "../components/chat/ThreadQuotaPicker";
import { clearTitlebarControls } from "../components/chat/titlebarClearance";
import { ThreadShareIndicator } from "../components/sharing/ThreadShareIndicator";
import { FwaiChatBotThreadChip } from "./chat/FwaiChatBotThreadChip";
import { FwaiSyncThreadChip } from "./sync/FwaiSyncEntryPoints";
import { readThreadShell } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { isSharedEnvironmentAtom } from "../state/sharing";
import { environmentThreadDetails } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

export type { FwaiGatewayThreadRoute, ThreadFwaiGateway };

export function useFwaiHeader(environmentId: EnvironmentId) {
  const sharedEnvironment = useAtomValue(isSharedEnvironmentAtom(environmentId));
  const canOperateEnvironment = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canLinkThreads = useAtomValue(
    serverEnvironment.createLinkGroup.permissionAtom(environmentId),
  );
  return {
    /** A shared environment lets a colleague send messages, never manage the owner's thread. */
    canOperateThread: canOperateEnvironment && !sharedEnvironment,
    canLinkThreads,
  };
}

/** The header's right padding clears the titlebar controls wherever they float. */
export function useFwaiBreadcrumbRef(breadcrumbContainerRef: RefObject<HTMLDivElement | null>) {
  const [attachBreadcrumbContainer] = useState(() => {
    const clear = clearTitlebarControls();
    return (node: HTMLDivElement | null) => {
      breadcrumbContainerRef.current = node;
      return clear(node);
    };
  });
  return attachBreadcrumbContainer;
}

/** Thread sharing and link groups, before upstream's guest share indicator. */
export function FwaiChatHeaderChips(props: {
  readonly threadRef: ScopedThreadRef;
  readonly isServerThread: boolean;
}) {
  if (!props.isServerThread) return null;
  return (
    <>
      <ThreadShareIndicator threadRef={props.threadRef} />
      <LinkGroupsHeaderChip threadRef={props.threadRef} />
      <FwaiChatBotThreadChip threadRef={props.threadRef} />
      <FwaiSyncThreadChip threadRef={props.threadRef} />
    </>
  );
}

export function FwaiGatewayTag(props: {
  readonly environmentId: EnvironmentId;
  readonly route: FwaiGatewayThreadRoute | null;
}) {
  if (!props.route) return null;
  return <FwaiGatewayThreadRouteTag environmentId={props.environmentId} route={props.route} />;
}

/** Link groups and the gateway quota project, after the movable thread details blocks. */
export function FwaiThreadDetailsSections(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly draftId?: unknown;
  readonly fwaiGateway?: ThreadFwaiGateway | null | undefined;
  readonly density: string;
}) {
  if (props.density !== "full" || props.draftId) return null;
  return (
    <>
      <ThreadLinkGroupsSection environmentId={props.environmentId} threadId={props.threadId} />
      {props.fwaiGateway ? (
        <ThreadQuotaPicker
          environmentId={props.environmentId}
          threadId={props.threadId}
          thread={props.fwaiGateway}
        />
      ) : null}
    </>
  );
}

/** What a rename starts from: the header shows some titles translated. An archived thread has no shell. */
export const storedThreadTitle = (threadRef: ScopedThreadRef): string | undefined =>
  readThreadShell(threadRef)?.title ??
  appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(threadRef))?.projection.thread.title;
