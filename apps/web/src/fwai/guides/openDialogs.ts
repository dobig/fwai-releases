// fwai: whether a dialog or menu is open anywhere, so a guide never comes up over one.
const DIALOGS = '[role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]';
/** A notice is a dialog to assistive technology, but nobody opened it; a guide is not in its own way. */
const NOT_THESE = '[data-slot^="toast-viewport"], [data-fwai-feature-guide]';

export const hasOpenDialog = (): boolean =>
  Array.from(document.querySelectorAll(DIALOGS)).some(
    (dialog) =>
      dialog.closest(NOT_THESE) === null && dialog.checkVisibility({ visibilityProperty: true }),
  );

/** Resolves once none is open. It watches the page only while somebody waits. */
export const noOpenDialog = (): Promise<void> =>
  new Promise((resolve) => {
    const settle = () => {
      if (hasOpenDialog()) return;
      observer.disconnect();
      resolve();
    };
    const observer = new MutationObserver(settle);
    observer.observe(document.body, { childList: true, subtree: true });
    settle();
  });
