// fwai: a note of fwai's to the Bot about its jobs.
import { FWAI_JOB_NOTE_IDS, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";

/** As the server names the item of a message (`IdAllocator.userTurnItem`). */
const NOTE_ITEM = new RegExp(
  `^turn-item:message:(?:${Object.values(FWAI_JOB_NOTE_IDS).map(encodeURIComponent).join("|")})`,
  "u",
);
/** It is not for the user, so no client draws it, with jobs closed again neither. */
export const isBotJobNote = (
  item: Pick<OrchestrationV2ProjectedTurnItem["item"], "type" | "id"> | undefined,
): boolean => item?.type === "notification" && NOTE_ITEM.test(item.id);
