import {
  ThreadId,
  TurnItemId,
  type EnvironmentId,
  type ProjectId,
  type SecretProviderId,
  type VaultEntryId,
  type VaultEntrySummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { secretRequestAnswerInput } from "./secretRequest.ts";
import {
  EMPTY_VAULT_DRAFT,
  secretRequestShowsSite,
  secretRequestSiteAnswer,
  secretRequestSiteDraft,
  secretRequestSiteIssue,
  vaultApprovalPrompt,
  vaultApprovalSite,
  vaultRequestDisplay,
  secretRequestVaultOptions,
  parseVaultDomains,
  toggleVaultScopeProject,
  vaultCreateInput,
  vaultDraftFromEntry,
  vaultDraftForRequest,
  vaultDraftIssue,
  vaultSaveFromRequest,
  vaultSaveFromRequestIssue,
  vaultPreviousVersionLabel,
  vaultSyncActions,
  vaultSyncShared,
  vaultSyncEnvironmentRows,
  vaultSyncPendingLabel,
  vaultSyncProblemMessage,
  vaultUpdateInput,
} from "./vault.ts";

const entry: VaultEntrySummary = {
  id: "entry-1" as VaultEntryId,
  name: "Staging admin",
  kind: "password",
  username: "admin",
  domains: ["staging.example.com"],
  scope: "global",
  version: 3,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-02T00:00:00.000Z",
};

describe("parseVaultDomains", () => {
  it("keeps the host of a pasted URL and drops duplicates", () => {
    expect(
      parseVaultDomains("https://Example.com:8443/login?next=1, example.com\napi.example.com"),
    ).toEqual(["example.com", "api.example.com"]);
  });
});

describe("vaultCreateInput", () => {
  it("names a password after its first domain when the name is left empty", () => {
    expect(
      vaultCreateInput({ ...EMPTY_VAULT_DRAFT, domains: "github.com, gitlab.com", value: "pw" }),
    ).toEqual({
      name: "github.com",
      kind: "password",
      domains: ["github.com", "gitlab.com"],
      scope: "global",
      value: "pw",
    });
  });

  it("needs a name for a token, which never carries a username", () => {
    const draft = {
      ...EMPTY_VAULT_DRAFT,
      kind: "token" as const,
      username: "ignored",
      domains: "github.com",
      value: "ghp_x",
    };
    expect(vaultDraftIssue(draft, "create")).toEqual({ kind: "incomplete" });
    const named = { ...draft, name: "GITHUB_TOKEN" };
    expect(vaultDraftIssue(named, "create")).toBeNull();
    expect(vaultCreateInput(named)).not.toHaveProperty("username");
  });

  it("requires a value only when creating", () => {
    const draft = { ...EMPTY_VAULT_DRAFT, name: "Note" };
    expect(vaultDraftIssue(draft, "create")).toEqual({ kind: "incomplete" });
    expect(vaultDraftIssue(draft, "edit")).toBeNull();
  });

  it("rejects a project scope with no project", () => {
    const scope = toggleVaultScopeProject(
      toggleVaultScopeProject("global", "p1" as ProjectId),
      "p1" as ProjectId,
    );
    expect(
      vaultDraftIssue({ ...EMPTY_VAULT_DRAFT, name: "x", value: "v", scope }, "create"),
    ).toEqual({ kind: "invalid", message: "Choose at least one project." });
  });
});

describe("vaultUpdateInput", () => {
  it("leaves the value out when the value input stays empty", () => {
    const draft = vaultDraftFromEntry(entry);
    expect(draft.value).toBe("");
    expect(vaultUpdateInput(entry, draft)).toBeNull();
    expect(vaultUpdateInput(entry, { ...draft, name: "Prod admin" })).toEqual({
      id: entry.id,
      name: "Prod admin",
    });
  });

  it("sends a typed value to replace the stored one", () => {
    expect(vaultUpdateInput(entry, { ...vaultDraftFromEntry(entry), value: "new" })).toEqual({
      id: entry.id,
      value: "new",
    });
  });

  it("clears the username with null", () => {
    expect(vaultUpdateInput(entry, { ...vaultDraftFromEntry(entry), username: "  " })).toEqual({
      id: entry.id,
      username: null,
    });
    expect(vaultUpdateInput(entry, { ...vaultDraftFromEntry(entry), kind: "token" })).toEqual({
      id: entry.id,
      kind: "token",
      username: null,
    });
  });

  it("ignores a reordered project scope", () => {
    const scoped = { ...entry, scope: { projects: ["a" as ProjectId, "b" as ProjectId] } };
    expect(
      vaultUpdateInput(scoped, {
        ...vaultDraftFromEntry(scoped),
        scope: { projects: ["b" as ProjectId, "a" as ProjectId] },
      }),
    ).toBeNull();
  });
});

describe("vaultSaveFromRequest", () => {
  it("keeps the request's suggestions and never carries a value", () => {
    const draft = vaultDraftForRequest({
      suggestedName: "Staging admin",
      suggestedDomains: ["staging.example.com"],
    });
    expect(vaultSaveFromRequestIssue(draft)).toBeNull();
    expect(vaultSaveFromRequest({ ...draft, value: "pw" })).toEqual({
      name: "Staging admin",
      kind: "password",
      domains: ["staging.example.com"],
      scope: "global",
    });
  });

  it("keeps a password's username and drops it for a token", () => {
    const draft = {
      ...vaultDraftForRequest({ suggestedDomains: ["github.com"] }),
      username: " alice ",
    };
    expect(vaultSaveFromRequest(draft).username).toBe("alice");
    expect(vaultSaveFromRequest({ ...draft, kind: "token", name: "GH" })).not.toHaveProperty(
      "username",
    );
  });

  it("falls back to the first domain for a password and asks for a name otherwise", () => {
    const draft = vaultDraftForRequest({ suggestedDomains: ["github.com"] });
    expect(vaultSaveFromRequest(draft).name).toBe("github.com");
    expect(vaultSaveFromRequestIssue({ ...draft, kind: "token" })).toEqual({
      kind: "incomplete",
    });
  });
});

describe("vaultSyncShared", () => {
  it("is on from joining until this machine leaves", () => {
    expect(vaultSyncShared("unavailable")).toBe(false);
    expect(vaultSyncShared("off")).toBe(false);
    expect(vaultSyncShared("waiting")).toBe(true);
    expect(vaultSyncShared("needs_rejoin")).toBe(true);
    expect(vaultSyncShared("on")).toBe(true);
  });
});

describe("vaultSyncActions", () => {
  it("offers a way back out of every joined state", () => {
    expect(vaultSyncActions("unavailable")).toEqual([]);
    expect(vaultSyncActions("off")).toEqual(["join"]);
    expect(vaultSyncActions("waiting")).toEqual(["leave"]);
    expect(vaultSyncActions("needs_rejoin")).toEqual(["join", "leave"]);
    expect(vaultSyncActions("on")).toEqual(["revoke", "rotate", "leave", "turnOff"]);
  });
});

describe("vaultSyncProblemMessage", () => {
  it("names the limit that was hit", () => {
    expect(vaultSyncProblemMessage({ reason: "quota_entry_size", entryName: "Big note" })).toBe(
      "Big note is over 64 KB and does not sync.",
    );
    expect(vaultSyncProblemMessage({ reason: "quota_entry_count" })).toContain("1000 entries");
    expect(vaultSyncProblemMessage({ reason: "quota_total_size" })).toContain("10 MB");
  });
});

describe("vaultSyncPendingLabel", () => {
  it("is hidden when nothing waits", () => {
    expect(vaultSyncPendingLabel(0)).toBeNull();
    expect(vaultSyncPendingLabel(1)).toBe("1 change waiting to upload");
    expect(vaultSyncPendingLabel(3)).toBe("3 changes waiting to upload");
  });
});

describe("vaultSyncEnvironmentRows", () => {
  const env = (id: string, isThis: boolean, hasKey = true) => ({
    environmentId: id as EnvironmentId,
    isThis,
    hasKey,
    enrolledAt: "2026-11-01T00:00:00.000Z",
  });
  const labels: Record<string, string> = { a: "Studio Mac", b: "Laptop" };

  it("lists this machine first and only lets others be revoked", () => {
    const rows = vaultSyncEnvironmentRows(
      { state: "on", environments: [env("c", false, false), env("a", false), env("b", true)] },
      (id) => labels[id],
    );
    expect(rows).toEqual([
      { environmentId: "b", label: "Laptop", detail: "This machine", canRevoke: false },
      {
        environmentId: "c",
        label: "Another machine",
        detail: "Waiting for its key",
        canRevoke: true,
      },
      { environmentId: "a", label: "Studio Mac", detail: undefined, canRevoke: true },
    ]);
  });

  it("revokes nothing while this machine is not fully joined", () => {
    const rows = vaultSyncEnvironmentRows(
      { state: "waiting", environments: [env("a", false), env("b", true)] },
      (id) => labels[id],
    );
    expect(rows.some((row) => row.canRevoke)).toBe(false);
  });
});

describe("vaultPreviousVersionLabel", () => {
  it("says what replaced the kept value", () => {
    const replacedAt = "2026-11-02T00:00:00.000Z";
    expect(vaultPreviousVersionLabel({ replacedAt, reason: "newer_edit" }, "2h ago")).toBe(
      "Replaced by a newer change 2h ago",
    );
    expect(vaultPreviousVersionLabel({ replacedAt, reason: "deleted" }, "2h ago")).toBe(
      "Deleted on another machine",
    );
  });
});

describe("secretRequestVaultOptions", () => {
  const match = {
    entry: {
      id: "entry-1" as VaultEntryId,
      name: "Staging",
      kind: "password",
      domains: ["staging.example.com"],
      scope: "global",
    },
    inScope: true,
  } as never;
  const vault = (matches: ReadonlyArray<unknown>) => ({ matches, suggestedDomains: [] }) as never;

  it("offers matching entries on a single-value card instead of saving", () => {
    expect(
      secretRequestVaultOptions({ hasFields: false, typed: true, vault: vault([match]) }),
    ).toEqual({ matches: [match], offerSaveToVault: false });
  });

  it("offers Save to vault on a typed single-value card with no match", () => {
    expect(secretRequestVaultOptions({ hasFields: false, typed: true, vault: vault([]) })).toEqual({
      matches: [],
      offerSaveToVault: true,
    });
    // A value read from a secret provider is not typed, so it is not kept.
    expect(
      secretRequestVaultOptions({ hasFields: false, typed: false, vault: vault([]) })
        .offerSaveToVault,
    ).toBe(false);
  });

  it("offers nothing from the vault on a card with fields or without vault access", () => {
    const none = { matches: [], offerSaveToVault: false };
    expect(
      secretRequestVaultOptions({ hasFields: true, typed: true, vault: vault([match]) }),
    ).toEqual(none);
    expect(secretRequestVaultOptions({ hasFields: true, typed: true, vault: vault([]) })).toEqual(
      none,
    );
    expect(secretRequestVaultOptions({ hasFields: false, typed: true, vault: null })).toEqual(none);
  });
});

describe("secretRequestAnswerInput with the vault", () => {
  const item = {
    id: TurnItemId.make("item-1"),
    threadId: ThreadId.make("thread-1"),
    label: "Token",
    placeholder: undefined,
    fields: undefined,
  };
  const entryId = "entry-1" as VaultEntryId;

  it("answers with a vault entry and adds the project only when asked", () => {
    expect(secretRequestAnswerInput(item, { type: "vault", entryId })?.answer).toEqual({
      type: "vault",
      entryId,
    });
    expect(
      secretRequestAnswerInput(item, { type: "vault", entryId, alsoAllowProject: true })?.answer,
    ).toEqual({ type: "vault", entryId, alsoAllowProject: true });
  });

  it("trims a typed value and keeps it in the vault only when asked", () => {
    const draft = { ...EMPTY_VAULT_DRAFT, name: "x", kind: "token" as const };
    const values = (value: string) => ({ "": value });
    expect(
      secretRequestAnswerInput(item, { type: "save", values: values("  "), saveToVault: draft }),
    ).toBeNull();
    expect(
      secretRequestAnswerInput(item, { type: "save", values: values(" s "), saveToVault: draft })
        ?.answer,
    ).toEqual({ type: "save", secret: "s", saveToVault: vaultSaveFromRequest(draft) });
    expect(secretRequestAnswerInput(item, { type: "save", values: values("s") })?.answer).toEqual({
      type: "save",
      secret: "s",
    });
  });

  it("holds the answer back while the Save to vault form has an issue", () => {
    const unnamed = { ...EMPTY_VAULT_DRAFT, kind: "token" as const };
    expect(vaultSaveFromRequestIssue(unnamed)).not.toBeNull();
    expect(
      secretRequestAnswerInput(item, { type: "save", values: { "": "s" }, saveToVault: unnamed }),
    ).toBeNull();
  });

  it("answers a card with fields with typed values only, never from the vault", () => {
    const fields = [
      { name: "user", label: "User", secret: false },
      { name: "pass", label: "Password", secret: true },
    ];
    const card = { ...item, fields } as never;
    expect(secretRequestAnswerInput(card, { type: "vault", entryId })).toBeNull();
    expect(
      secretRequestAnswerInput(card, {
        type: "save",
        values: { user: "u", pass: "p" },
        saveToVault: { ...EMPTY_VAULT_DRAFT, name: "x", kind: "token" },
      }),
    ).toBeNull();
    expect(
      secretRequestAnswerInput(card, { type: "save", values: { user: "u", pass: " p " } })?.answer,
    ).toEqual({ type: "save", values: { user: "u", pass: "p" } });
  });
});

describe("vaultRequestDisplay", () => {
  const vault = { entryId: "entry-1" as VaultEntryId, entryName: "Staging" as never };
  const approval = { ...vault, requestedByAccountId: "acct-bob" };

  it("leaves requests without a vault entry to the value form", () => {
    expect(vaultRequestDisplay({ secretStatus: "pending" }, "local")).toBeNull();
  });

  it("reports the owner's own use, and says when a command can read the value", () => {
    expect(vaultRequestDisplay({ secretStatus: "saved", vault }, "local")).toMatchObject({
      outcome: "used",
      label: "Used Staging",
    });
    expect(
      vaultRequestDisplay({ secretStatus: "saved", delivery: "file", vault }, "local"),
    ).toMatchObject({ outcome: "used", label: "A command can read Staging" });
  });

  it("asks the owner while another account's run waits, only where it was asked", () => {
    expect(vaultRequestDisplay({ secretStatus: "pending", vault: approval }, "local")).toEqual({
      kind: "approval-pending",
      entryName: "Staging",
      requestedByAccountId: "acct-bob",
      confirmSite: false,
    });
    expect(
      vaultRequestDisplay({ secretStatus: "pending", vault: approval }, "inherited")?.kind,
    ).toBe("pending-elsewhere");
  });

  it("shows how an approval ended", () => {
    const outcome = (secretStatus: "saved" | "declined" | "cancelled") => {
      const display = vaultRequestDisplay({ secretStatus, vault: approval }, "local");
      return display?.kind === "done" ? display.outcome : null;
    };
    expect([outcome("saved"), outcome("declined"), outcome("cancelled")]).toEqual([
      "used",
      "denied",
      "expired",
    ]);
  });
});

describe("vaultApprovalPrompt", () => {
  it("names the requester, entry and thread", () => {
    expect(
      vaultApprovalPrompt({ requesterName: "Bob", entryName: "Staging", threadTitle: "Deploy" }),
    ).toBe("Bob wants to use Staging in Deploy");
    expect(
      vaultApprovalPrompt({ requesterName: "Bob", entryName: "Staging", threadTitle: undefined }),
    ).toBe("Bob wants to use Staging");
  });
});

describe("the site a typed value may be typed into pages on", () => {
  const item = {
    id: TurnItemId.make("item-1"),
    threadId: ThreadId.make("thread-1"),
    label: "Password",
    placeholder: undefined,
    fields: undefined,
  };

  it("shows only on a single value handed over as a reference", () => {
    expect(secretRequestShowsSite({})).toBe(true);
    expect(secretRequestShowsSite({ delivery: "file" })).toBe(false);
    expect(secretRequestShowsSite({ fields: [{ name: "a", label: "A" }] } as never)).toBe(false);
    expect(
      secretRequestShowsSite({
        vault: { entryId: "entry-1" as VaultEntryId, entryName: "Staging" as never },
      }),
    ).toBe(false);
  });

  it("starts at the page the agent asked on, and empty means any site", () => {
    expect(secretRequestSiteDraft({ site: "login.example.com" })).toBe("login.example.com");
    expect(secretRequestSiteDraft({})).toBe("");
    expect(secretRequestSiteAnswer("https://Login.Example.com/session")).toBe("login.example.com");
    expect(secretRequestSiteAnswer("  ")).toBeNull();
    expect(vaultApprovalSite("")).toBeUndefined();
  });

  it("answers with the site whether or not it is saved to the vault", () => {
    const draft = { ...EMPTY_VAULT_DRAFT, name: "x", kind: "password" as const };
    const answer = (reply: Parameters<typeof secretRequestAnswerInput>[1]) =>
      secretRequestAnswerInput(item, reply)?.answer;
    expect(answer({ type: "save", values: { "": "s" }, site: "example.com" })).toEqual({
      type: "save",
      secret: "s",
      site: "example.com",
    });
    expect(answer({ type: "save", values: { "": "s" }, site: "" })).toEqual({
      type: "save",
      secret: "s",
      site: null,
    });
    expect(
      answer({ type: "save", values: { "": "s" }, site: "example.com", saveToVault: draft }),
    ).toEqual({
      type: "save",
      secret: "s",
      site: "example.com",
      saveToVault: vaultSaveFromRequest(draft),
    });
  });

  it("answers a secret provider reference with the site too", () => {
    const source = {
      id: "vault" as SecretProviderId,
      label: "Vault",
      isReference: (reference: string) => reference.startsWith("op://"),
      referencePlaceholder: "op://vault/item/field",
      invalidReferenceMessage: "Use op://.",
    };
    const reference = { provider: "vault", reference: "op://a/b/c" };
    const answer = (site: string) =>
      secretRequestAnswerInput(item, { type: "reference", source, reference: "op://a/b/c", site })
        ?.answer;
    expect(answer("login.example.com")).toEqual({
      type: "reference",
      reference,
      site: "login.example.com",
    });
    expect(answer("")).toEqual({ type: "reference", reference, site: null });
    expect(answer("a.com, b.com")).toBeUndefined();
  });

  it("refuses more than one site instead of keeping only the first", () => {
    expect(secretRequestSiteAnswer("a.com, b.com")).toBeUndefined();
    expect(secretRequestSiteIssue("a.com b.com")).toBe(
      "Enter one site, or clear it to allow any site.",
    );
    expect(secretRequestSiteIssue("a.com")).toBeNull();
    expect(secretRequestSiteIssue("")).toBeNull();
    expect(vaultApprovalSite("a.com, b.com")).toBeUndefined();
    expect(
      secretRequestAnswerInput(item, { type: "save", values: { "": "s" }, site: "a.com, b.com" }),
    ).toBeNull();
  });

  it("asks the owner to confirm the site of an entry without domains", () => {
    const vault = {
      entryId: "entry-1" as VaultEntryId,
      entryName: "Staging" as never,
      confirmSite: true,
    };
    expect(vaultRequestDisplay({ secretStatus: "pending", vault }, "local")).toEqual({
      kind: "approval-pending",
      entryName: "Staging",
      confirmSite: true,
    });
    expect(
      vaultApprovalPrompt({ requesterName: undefined, entryName: "Staging", threadTitle: "x" }),
    ).toBe("Type Staging into a page?");
  });
});
