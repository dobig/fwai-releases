import * as Layer from "effect/Layer";

import * as VaultService from "./VaultService.ts";

/** `dependencies` plus a VaultService built on them, for tests of services that use the vault. */
export const withVault = <A, E, R>(dependencies: Layer.Layer<A, E, R>) =>
  VaultService.layer.pipe(Layer.provideMerge(dependencies));
