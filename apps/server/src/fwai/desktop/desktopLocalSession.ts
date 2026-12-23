/**
 * The subject of sessions minted from a local grant (FwaiDesktopLocalGrant), whose code only ever
 * sits in a file in this server's state directory.
 */
export const DESKTOP_LOCAL_GRANT_SUBJECT = "fwai-desktop-local";

/**
 * A desktop relinks with a fresh grant each time, so its new session replaces the one before
 * instead of leaving it active until it expires.
 */
export const fwaiDesktopLocalSessionOptions = (subject: string) =>
  subject === DESKTOP_LOCAL_GRANT_SUBJECT ? { replaceActiveForSubjectAndMethod: true } : {};
