import { type FwaiConfirmCard, FwaiConfirmCardId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { FwaiConfirmCardView } from "./FwaiConfirmCardView";

// A group request's card says who asked for what and what it needs; the tool, its arguments and
// the AI's note wait behind ⓘ; it may be allowed for the rest of the request, behind ⋯.

const card = (input: Partial<FwaiConfirmCard> = {}): FwaiConfirmCard => ({
  cardId: FwaiConfirmCardId.make("card-1"),
  threadId: ThreadId.make("thread-1"),
  deliveryId: "delivery-1",
  tool: "request_secret",
  permissions: ["fwai.secrets.use"],
  lasting: false,
  requester: {
    kind: "user",
    bot: "Planner",
    group: "Release crew",
    person: "@alice",
    request: "@Planner post last night's staging numbers",
  },
  need: { kind: "vault-use", name: "STAGING_TOKEN" },
  arguments: '{\n  "name": "STAGING_TOKEN"\n}',
  note: "The dashboard needs a login.",
  summary: "English summary",
  createdAt: "2026-12-24T00:00:00.000Z",
  expiresAt: "2026-12-24T01:00:00.000Z",
  ...input,
});

it("says who asked for what, hides the details until asked, and offers this run", async () => {
  const onAnswer = vi.fn();
  await using screen = await render(
    <FwaiConfirmCardView card={card()} canAnswer busy={false} onAnswer={onAnswer} />,
  );
  await expect.element(screen.getByText("Group chat request needs your approval")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        '@alice in "Release crew" asked Planner: @Planner post last night\'s staging numbers',
      ),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText('Needs: Use "STAGING_TOKEN" from your vault'))
    .toBeVisible();
  await expect.element(screen.getByText("request secret")).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Details" }).click();
  await expect.element(screen.getByText("request secret")).toBeVisible();
  await expect.element(screen.getByText(/The dashboard needs a login/)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Allow for this run" }))
    .not.toBeInTheDocument();
  await screen.getByRole("button", { name: "More approval options" }).click();
  await screen.getByRole("menuitem", { name: "Allow for this run" }).click();
  expect(onAnswer).toHaveBeenCalledWith("approve_for_run");
});

it("titles a card of no group request as a tool request, without this run", async () => {
  await using screen = await render(
    <FwaiConfirmCardView
      card={card({ deliveryId: undefined, requester: undefined, need: undefined })}
      canAnswer={false}
      busy={false}
      onAnswer={() => {}}
    />,
  );
  await expect.element(screen.getByText("Tool request")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "More approval options" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Decline" })).toBeDisabled();
  await expect.element(screen.getByText("Waiting for the AI's owner")).toBeVisible();
});
