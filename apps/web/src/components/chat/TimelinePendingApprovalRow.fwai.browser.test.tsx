import { threadCapabilities } from "@t3tools/client-runtime/sharing/shared-threads";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import type { PendingApproval } from "../../session-logic";
import { TimelinePendingApprovalRow } from "./TimelinePendingApprovalRow";
import { TimelineRowCtx, type TimelineRowSharedState } from "./timelineRowContext";

const access = vi.hoisted(() => ({
  shared: { sharedEnvironment: false, requireApproval: undefined as boolean | undefined },
}));

vi.mock(import("../../state/sharing"), async (original) => ({
  ...(await original()),
  threadCapabilitiesAtom: () =>
    Atom.make(
      threadCapabilities({
        sharedEnvironment: access.shared.sharedEnvironment,
        role: access.shared.sharedEnvironment ? "collaborator" : null,
        requireApproval: access.shared.requireApproval,
      }),
    ),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));

function setup(shared: typeof access.shared) {
  access.shared = shared;
}

const approval: PendingApproval = {
  requestId: RuntimeRequestId.make("approval-1"),
  requestKind: "command",
  createdAt: "2026-11-30T00:00:00.000Z",
  detail: "rm -rf build",
  responseCapability: "live",
  options: [
    { decision: "decline", label: "Deny" },
    { decision: "accept", label: "Allow once" },
  ],
};

// Upstream's row reads only these; a collaborator's session cannot manage the thread.
const rowState = {
  respondingRequestIds: [],
  canOperateThread: false,
  onRespondToApproval: async () => {},
  threadRef: { environmentId: EnvironmentId.make("env-shared"), threadId: ThreadId.make("t-1") },
} as unknown as TimelineRowSharedState;

const renderRow = (state: TimelineRowSharedState) =>
  render(
    <TimelineRowCtx value={state}>
      <TimelinePendingApprovalRow approval={approval} />
    </TimelineRowCtx>,
  );

it("lets a collaborator whose share skips the owner answer an approval", async () => {
  setup({ sharedEnvironment: true, requireApproval: false });
  await using screen = await renderRow(rowState);
  await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  await expect.element(screen.getByText("Waiting for the owner")).not.toBeInTheDocument();
});

it("shows a collaborator without approval rights that the owner answers", async () => {
  setup({ sharedEnvironment: true, requireApproval: true });
  await using screen = await renderRow(rowState);
  await expect.element(screen.getByText("Waiting for the owner")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeDisabled();
});

it("leaves the owner's own threads to upstream's rules", async () => {
  setup({ sharedEnvironment: false, requireApproval: undefined });
  await using screen = await renderRow({ ...rowState, canOperateThread: true });
  await expect.element(screen.getByRole("button", { name: "Allow once" })).toBeEnabled();
  await expect.element(screen.getByText("Waiting for the owner")).not.toBeInTheDocument();
});
