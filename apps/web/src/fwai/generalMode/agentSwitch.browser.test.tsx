import { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { shownComputer, useAgentSwitch } from "./agentSwitch";
import { AssistantNotes } from "./AssistantNotes";

const LAPTOP = EnvironmentId.make("laptop");
const DESKTOP = EnvironmentId.make("desktop");

interface Relay {
  readonly agent: { readonly environmentId: EnvironmentId } | null;
  readonly loaded: boolean;
}
const on = (environmentId: EnvironmentId): Relay => ({ agent: { environmentId }, loaded: true });
const OFF: Relay = { agent: null, loaded: true };

/** The laptop's page. `stored` is what the laptop last answered, which a move leaves behind. */
function LaptopPage({ relay, stored }: { readonly relay: Relay; readonly stored: boolean }) {
  const { answered, enabled } = useAgentSwitch(
    LAPTOP,
    { enabled: stored, relayLinked: true },
    relay,
  );
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <>
      <output>{enabled ? "on" : "off"}</output>
      <button type="button" onClick={() => answered(!enabled, relay.agent)}>
        Switch
      </button>
      <AssistantNotes
        enabled={enabled}
        stored="Stored notes"
        draft={draft}
        busy={false}
        onDraft={setDraft}
        onSave={() => {}}
      />
    </>
  );
}

it("follows the relay when the assistant moves or stops elsewhere, and keeps unsaved notes", async () => {
  await using screen = await render(<LaptopPage relay={on(LAPTOP)} stored />);
  const shown = screen.getByRole("status");
  const notes = screen.getByRole("textbox", { name: "Notes for your assistant" });
  await expect.element(shown).toHaveTextContent("on");

  await screen.rerender(<LaptopPage relay={OFF} stored />);
  await expect.element(shown).toHaveTextContent("off");
  await expect.element(notes).not.toBeInTheDocument();

  await screen.rerender(<LaptopPage relay={on(LAPTOP)} stored />);
  await notes.fill("Half a thought");
  await screen.rerender(<LaptopPage relay={on(DESKTOP)} stored />);
  await expect.element(shown).toHaveTextContent("off");
  await expect.element(notes).toHaveValue("Half a thought");
  await expect.element(screen.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("shows a switch as answered only until the relay's next word", async () => {
  await using screen = await render(<LaptopPage relay={OFF} stored={false} />);
  const shown = screen.getByRole("status");
  await screen.getByRole("button", { name: "Switch" }).click();
  await expect.element(shown).toHaveTextContent("on");
  await screen.rerender(<LaptopPage relay={on(LAPTOP)} stored />);
  await expect.element(shown).toHaveTextContent("on");
  // The relay's word is again what it was when the switch was answered.
  await screen.rerender(<LaptopPage relay={OFF} stored />);
  await expect.element(shown).toHaveTextContent("off");
});

it("shows the chosen computer only while it exists", () => {
  const [laptop, desktop] = [{ environmentId: LAPTOP }, { environmentId: DESKTOP }];
  expect(shownComputer([laptop, desktop], DESKTOP, laptop, LAPTOP)).toBe(DESKTOP);
  expect(shownComputer([laptop], DESKTOP, null, LAPTOP)).toBe(LAPTOP);
});
