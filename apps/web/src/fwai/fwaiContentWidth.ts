import { DETAILS_CARD_CLEARANCE } from "~/components/chat/chatCanvasLayout";

/**
 * The canvas layout reflows chat beside a mini player only when the details card did not narrow
 * the lane. A chat width that grows with the pane is narrowed by the card on mid-size canvases,
 * so it is capped at the room left beside the card before the layout runs.
 */
export const fwaiMaxChatWidthBesideCard = (
  measurements: { readonly maxChatWidth: number; readonly padding: number },
  card: { readonly left: number } | null,
) =>
  card
    ? Math.min(measurements.maxChatWidth, card.left - DETAILS_CARD_CLEARANCE - measurements.padding)
    : measurements.maxChatWidth;
