// fwai: the environments' names with those of colleagues' translated (dobig/fwai_code#843).
import { useAtomValue } from "@effect/atom-react";
import { isSharedEnvironmentEntry } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
import { sharedEnvironmentName } from "./storedNames";

const sharedEnvironmentIdsAtom = Atom.make((get) => {
  const next = [...get(environmentCatalog.catalogValueAtom).entries].flatMap(
    ([environmentId, entry]) => (isSharedEnvironmentEntry(entry) ? [environmentId] : []),
  );
  const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("fwai-shared-environment-ids"));

export function useShownEnvironmentNames<
  Identity extends { readonly environmentId: EnvironmentId; readonly label: string },
>(identities: ReadonlyArray<Identity>): ReadonlyArray<Identity> {
  const m = useMessages();
  const shared = useAtomValue(sharedEnvironmentIdsAtom);
  if (shared.length === 0) return identities;
  return identities.map((identity) =>
    shared.includes(identity.environmentId)
      ? { ...identity, label: sharedEnvironmentName(identity.label, m) }
      : identity,
  );
}
