import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, type FwaiSyncDesktopBridge } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { closeSyncDialog, syncDialogAtom } from "./desktopSyncState";
import { FwaiSyncBindDialog, syncTargetsAtom } from "./FwaiSyncBindDialog";
import { useFwaiSyncPaletteSources } from "./fwaiSyncPalette";

// A stage with cloud environments; without one (prod for now) cloud sync hides.
vi.stubEnv("VITE_T3CODE_FWAI_CLOUD_URL", "https://cloud.example.test");

const CLOUD = EnvironmentId.make("env-cloud");
const OTHER = EnvironmentId.make("env-laptop");

function installDesktop() {
  const fwaiSync = {
    listBindings: async () => [],
    listEvents: async () => [],
    onBindingsChanged: () => () => {},
    onStatus: () => () => {},
    onEvent: () => () => {},
  } as unknown as FwaiSyncDesktopBridge;
  const pickFolder = vi.fn(async () => "/Users/me/my app");
  window.desktopBridge = { fwaiSync, pickFolder } as unknown as NonNullable<
    typeof window.desktopBridge
  >;
  return {
    fwaiSync,
    pickFolder,
    [Symbol.dispose]: () => {
      delete window.desktopBridge;
      closeSyncDialog();
    },
  };
}

/** The cloud environment is connected and this client may write files there. */
const registryWithCloud = () => AtomRegistry.make({ initialValues: [[syncTargetsAtom, [CLOUD]]] });

function AddProjectSources(props: { readonly environmentId: EnvironmentId }) {
  const sources = useFwaiSyncPaletteSources()(props.environmentId);
  return (
    <ul>
      {sources.map((source) => (
        <li key={source.value}>
          <button type="button" onClick={() => void source.run()}>
            {source.title}
          </button>
        </li>
      ))}
    </ul>
  );
}

describe("Add project in a cloud environment", () => {
  it("offers a local folder synced to the cloud, on the cloud environment only", async () => {
    using _desktop = installDesktop();
    await using _screen = await render(
      <RegistryContext.Provider value={registryWithCloud()}>
        <AddProjectSources environmentId={CLOUD} />
        <AddProjectSources environmentId={OTHER} />
      </RegistryContext.Provider>,
    );
    const entry = page.getByRole("button", {
      name: "Choose a local folder (synced to the cloud)",
    });
    await expect.element(entry).toBeVisible();
    expect(page.getByRole("button").all()).toHaveLength(1);

    await userEvent.click(entry);
    expect(appAtomRegistry.get(syncDialogAtom)).toEqual({ kind: "bind", environmentId: CLOUD });
  });

  it("is not offered without the desktop app", async () => {
    await using _screen = await render(
      <RegistryContext.Provider value={registryWithCloud()}>
        <AddProjectSources environmentId={CLOUD} />
      </RegistryContext.Provider>,
    );
    expect(page.getByRole("button").all()).toHaveLength(0);
  });

  it("opens the bind dialog on that environment with /workspace/<folder> as the cloud folder", async () => {
    using desktop = installDesktop();
    await using _screen = await render(
      <RegistryContext.Provider value={registryWithCloud()}>
        <FwaiSyncBindDialog sync={desktop.fwaiSync} environmentId={CLOUD} onClose={vi.fn()} />
      </RegistryContext.Provider>,
    );
    await expect
      .element(page.getByRole("combobox", { name: "Cloud environment" }))
      .toHaveTextContent("env-cloud");
    await userEvent.click(page.getByRole("button", { name: "Choose…" }));
    await expect.element(page.getByLabelText("Local folder")).toHaveValue("/Users/me/my app");
    await expect
      .element(page.getByLabelText("Folder in the cloud"))
      .toHaveValue("/workspace/my-app");
    await expect.element(page.getByRole("button", { name: "Start syncing" })).toBeEnabled();
  });
});
