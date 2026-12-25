// fwai: upstream mobile behaviour fwai keeps off, each read by a `// fwai:` hook at its source.

/** Upstream reopens the last chat when a phone returns to Chats from another tab; fwai shows the thread list. */
export const FWAI_IOS_CHATS_REOPENS_LAST_THREAD = false;

/** Upstream's welcome screen offers T3 Connect sign-in on an empty launch; fwai's account gate signs in first. */
export const FWAI_MOBILE_CONNECT_WELCOME = false;

/**
 * Upstream's Pull requests, Issues and Usage tabs, hidden from the tab bar until shown in Settings →
 * Navigation tabs, so it keeps Threads, Messages, Inbox and Voice (dobig/fwai_code#473). Settings
 * opens them either way.
 */
export const FWAI_MOBILE_TABS_HIDDEN_BY_DEFAULT = ["pullRequests", "issues", "usage"] as const;
