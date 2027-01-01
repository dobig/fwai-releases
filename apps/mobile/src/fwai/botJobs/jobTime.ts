// fwai: the times of fwai Bot's jobs and schedules, in the reader's language and calendar.
import { jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { msg, part, plural, useMessages } from "gt-react-native";

import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import type { MessageResolver } from "../../i18n/messages";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const calendarDay = (at: number) => {
  const date = new Date(at);
  // Calendar days, not spans of 24 hours: a day the clocks change on is one day too.
  return Math.round(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY);
};

export type JobMoment = (at: number, now: number) => string;

/** `14:20`, `Yesterday 17:35`, `tomorrow 09:00`, `12/19 09:00`, on the clock the chat uses. */
export function useJobMoment(): JobMoment {
  const m = useMessages();
  const format = useMessageTimeFormatter();
  return (at, now) => {
    const iso = new Date(at).toISOString();
    // Seen from its own day a time stands alone.
    const time = format(iso, at);
    const days = calendarDay(at) - calendarDay(now);
    if (days === -1) return m(msg`Yesterday ${{ time }}`);
    if (days === 1) return m(msg`Tomorrow ${{ time }}`);
    return format(iso, now);
  };
}

/** `6 min`, `2 hr`, `3 days`; null under a minute, which is not worth saying. */
export function jobSpan(ms: number, m: MessageResolver): string | null {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return null;
  if (minutes < 60) return m(msg`${{ minutes }} min`);
  const hours = Math.floor(ms / HOUR);
  if (hours < 24) return m(msg`${{ hours }} hr`);
  const count = Math.floor(ms / DAY);
  return m(
    msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`,
  );
}

export function jobAgo(at: number, now: number, m: MessageResolver): string {
  const minutes = Math.floor((now - at) / MINUTE);
  if (minutes < 1) return m(msg("just now"));
  if (minutes < 60) return m(msg`${{ minutes }} min ago`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return m(msg`${{ hours }} hr ago`);
  const count = Math.floor(hours / 24);
  return m(
    msg`${plural({ count }, { one: part`${{ count }} day ago`, other: part`${{ count }} days ago` })}`,
  );
}

export function jobWaited(since: number, now: number, m: MessageResolver): string {
  const span = jobSpan(now - since, m);
  return span === null ? jobAgo(since, now, m) : m(jobText.waited(span));
}
