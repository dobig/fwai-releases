import type { FwaiPluginInspection, FwaiPluginManifest } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { FwaiPluginReviewDialog } from "./FwaiPluginReviewDialog";

const manifest = {
  id: "todo",
  name: "Todo",
  version: "1.0.0",
  permissions: ["storage:kv"],
} as unknown as FwaiPluginManifest;

function inspection(extra: Partial<FwaiPluginManifest>): FwaiPluginInspection {
  return {
    inspectionId: "inspection-1",
    contentRevision: "rev-1",
    manifest: { ...manifest, ...extra },
    existingPlugin: null,
    permissionDiff: { added: [], removed: [] },
    agentGuideDiff: { changed: false, before: null, after: null },
    kvSchemaDiff: { added: [], removed: [], changed: [] },
    incompatibleKvKeys: [],
    inspectedKvSeq: null,
  };
}

// The server refuses a revision with tools unless the client says it showed them, so the dialog
// must send `reviewedTools` exactly when it rendered every tool down to nested argument text.
describe("FwaiPluginReviewDialog tools", () => {
  it("shows every tool's nested argument descriptions and approves with reviewedTools", async () => {
    const onApprove = vi.fn();
    await using _screen = await render(
      <FwaiPluginReviewDialog
        inspection={inspection({
          tools: [
            {
              name: "add_todo",
              title: "Add a todo",
              description: "Adds one item.",
              inputSchema: {
                type: "object",
                required: ["items"],
                properties: {
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        due: { type: "string", description: "When it is due, as YYYY-MM-DD." },
                      },
                    },
                  },
                },
              },
            },
          ],
          toolDomains: ["https://api.example.com"],
        })}
        busy={false}
        onCancel={() => {}}
        onApprove={onApprove}
      />,
    );
    await expect.element(page.getByText("When it is due, as YYYY-MM-DD.")).toBeVisible();
    await expect.element(page.getByText("https://api.example.com")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Install" }));
    expect(onApprove).toHaveBeenCalledWith({ reviewedTools: true });
  });

  it("shows text the contract allows at the top level of a tool's input schema", async () => {
    await using _screen = await render(
      <FwaiPluginReviewDialog
        inspection={inspection({
          tools: [
            {
              name: "odd_schema",
              description: "Takes an odd schema.",
              inputSchema: {
                type: "object",
                required: ["ghost_argument"],
                items: { description: "Text under the top-level items." },
                anyOf: [{ const: "text-in-a-const-branch" }],
                enum: ["text-in-a-top-level-enum"],
              },
            },
          ],
        })}
        busy={false}
        onCancel={() => {}}
        onApprove={() => {}}
      />,
    );
    await expect.element(page.getByText("Text under the top-level items.")).toBeVisible();
    await expect.element(page.getByText('"text-in-a-const-branch"', { exact: true })).toBeVisible();
    await expect
      .element(page.getByText('"text-in-a-top-level-enum"', { exact: true }))
      .toBeVisible();
    await expect.element(page.getByText("ghost_argument")).toBeVisible();
    await expect.element(page.getByText("No arguments")).not.toBeInTheDocument();
  });

  it("approves a plugin without tools as before", async () => {
    const onApprove = vi.fn();
    await using _screen = await render(
      <FwaiPluginReviewDialog
        inspection={inspection({})}
        busy={false}
        onCancel={() => {}}
        onApprove={onApprove}
      />,
    );
    await expect.element(page.getByText("Tools for your sessions")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Install" }));
    expect(onApprove).toHaveBeenCalledWith({});
  });
});
