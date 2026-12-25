// fwai: a tool's thread copy, carried by this app as its Copy to environment does.
import { fwaiThreadCopyClientFor } from "@t3tools/client-runtime/state/fwai-thread-copy";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { threadCopy, threadCopyTargetsAtom } from "../threadCopy/threadCopyState";

export const fwaiThreadCopyClient = fwaiThreadCopyClientFor({
  registry: appAtomRegistry,
  targetsAtom: threadCopyTargetsAtom,
  label: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))?.entry.target
      .label ?? null,
  projectsAtom: environmentProjects.projectsAtom,
  canCopyCodeAtom: threadCopy.canCopyCodeAtom,
  copy: threadCopy.copy,
});
