// fwai: what server browser tests that build the whole browser need for its vault fill.
import { ProjectId, SecretRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SecretRequests from "../../secrets/SecretRequests.ts";
import type * as Domains from "../../vault/domains.ts";

/** SecretRequests whose refs any page may take; `onRead` sees each value read. */
export const secretRequests = (onRead: () => void = () => {}) =>
  Layer.mock(SecretRequests.SecretRequests)({
    openFill: () =>
      Effect.sync(onRead).pipe(Effect.as({ value: "vault-value", site: { type: "any" as const } })),
    spendFill: () => Effect.void,
  });

/** A `typeVaultSecret` input for the first text field. */
export const fillInput = {
  secretRef: SecretRef.make("secret-ref:00000000000000000000000000000001"),
  projectId: ProjectId.make("project-1"),
  selector: "input",
};

/** Where a ref from an entry with these domains may be typed: nowhere until one is confirmed. */
export const entrySite = (domains: ReadonlyArray<string>): Domains.FillSite =>
  domains.length === 0 ? { type: "unconfirmed" } : { type: "domains", domains };
