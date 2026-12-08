/** Where messages live in the web app; the sidebar toggle derives its side from it. */
export const CHAT_HOME_PATH = "/chat";
export const CHAT_CONTACTS_PATH = "/chat/contacts";

export function isChatPath(pathname: string): boolean {
  return pathname === CHAT_HOME_PATH || pathname.startsWith(`${CHAT_HOME_PATH}/`);
}
