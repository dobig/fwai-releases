import { createFwaiUnreadFirst } from "@t3tools/client-runtime/state/thread-list";
import { useState } from "react";

/** One per list: the open thread holds its place among unread rows until the user leaves it. */
export function useFwaiUnreadFirst() {
  const [tracker] = useState(createFwaiUnreadFirst);
  return tracker;
}
