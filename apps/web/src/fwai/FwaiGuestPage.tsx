import { GuestPage } from "../components/guest/GuestPage";

/** The guest share page is one pane; its chat width follows the page (fwaiContentWidth.css). */
export function FwaiGuestPage() {
  return (
    <div data-fwai-content-pane="">
      <GuestPage />
    </div>
  );
}
