import { RegistryContext } from "@effect/atom-react";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  preferences: undefined as unknown,
  /** The relay's session: null until the cloud account service has activated it. */
  session: { ready: false },
  calls: [] as Array<string>,
}));

vi.mock("../../state/chat", async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const preferencesValueAtom = Atom.make({
    enabled: true,
    loaded: false,
    ready: true,
    signedIn: false,
    saving: false,
    error: Option.none(),
    pushPreview: true,
    pushLocale: null,
  }).pipe(Atom.keepAlive);
  fixture.preferences = preferencesValueAtom;
  return { chat: { preferencesValueAtom, previewInvitation: "previewInvitation" } };
});
vi.mock("../../state/use-atom-command", () => ({
  // Like the relay: without a session the invitation cannot be read and looks gone.
  useAtomCommand: () => (invitationId: string) => {
    fixture.calls.push(invitationId);
    return Promise.resolve(
      fixture.session.ready
        ? { _tag: "Success", value: { invitation: { id: invitationId }, members: [] } }
        : { _tag: "Failure", cause: "no session" },
    );
  },
}));

const { invitationPreviewReadKey, useInvitationPreview } = await import("./useInvitationPreview");

function Probe() {
  return <p>{useInvitationPreview("inv-1").status}</p>;
}

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) unmount();
  fixture.calls.length = 0;
  fixture.session.ready = false;
});

async function render(registry: AtomRegistry.AtomRegistry) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    ),
  );
  roots.push(() => act(() => root.unmount()));
  return () => container.textContent;
}

type Preferences = Record<string, unknown>;

describe("useInvitationPreview", () => {
  it("waits for the relay session at a cold start from the notification, then reads it", async () => {
    const registry = AtomRegistry.make();
    const preferences = fixture.preferences as Atom.Writable<Preferences>;
    const status = await render(registry);
    // The sheet is open but the session is not: nothing is read, so nothing looks gone.
    expect(fixture.calls).toEqual([]);
    expect(status()).toBe("loading");

    fixture.session.ready = true;
    await act(async () =>
      registry.set(preferences, { ...registry.get(preferences), signedIn: true, loaded: true }),
    );
    expect(fixture.calls).toEqual(["inv-1"]);
    expect(status()).toBe("ready");
  });

  it("tries when the account's read failed (offline), and again once the session is ready", async () => {
    const registry = AtomRegistry.make();
    const preferences = fixture.preferences as Atom.Writable<Preferences>;
    registry.set(preferences, {
      ...registry.get(preferences),
      loaded: false,
      error: Option.some("offline"),
    });
    const status = await render(registry);
    expect(fixture.calls).toEqual(["inv-1"]);
    expect(status()).toBe("failed");

    fixture.session.ready = true;
    await act(async () =>
      registry.set(preferences, {
        ...registry.get(preferences),
        loaded: true,
        error: Option.none(),
      }),
    );
    expect(fixture.calls).toEqual(["inv-1", "inv-1"]);
    expect(status()).toBe("ready");
  });
});

describe("invitationPreviewReadKey", () => {
  it("reads once the relay answered, tries on a failed read, and waits otherwise", () => {
    expect(invitationPreviewReadKey({ loaded: true, error: Option.none() })).toBe("session");
    expect(invitationPreviewReadKey({ loaded: false, error: Option.some("x" as never) })).toBe(
      "unconfirmed",
    );
    expect(invitationPreviewReadKey({ loaded: false, error: Option.none() })).toBeNull();
  });
});
