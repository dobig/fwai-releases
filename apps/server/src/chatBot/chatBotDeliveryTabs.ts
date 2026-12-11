// fwai: preview tabs a group chat delivery opened itself, with the thread each belongs to. The
// gate lets the delivery reuse only these; when the delivery ends they are the ones closed.

const DELIVERIES_REMEMBERED = 2_000;
/** deliveryId → tabId → the thread whose run opened it. */
const tabs = new Map<string, Map<string, string>>();

export const rememberDeliveryTab = (deliveryId: string, tabId: string, threadId: string) => {
  const own = tabs.get(deliveryId) ?? new Map<string, string>();
  own.set(tabId, threadId);
  tabs.delete(deliveryId);
  tabs.set(deliveryId, own);
  for (const oldest of tabs.keys()) {
    if (tabs.size <= DELIVERIES_REMEMBERED) break;
    tabs.delete(oldest);
  }
};

export const deliveryTabIds = (deliveryId: string): ReadonlySet<string> =>
  new Set(tabs.get(deliveryId)?.keys() ?? []);

/** The delivery's tabs, forgotten as they are handed over. */
export const takeDeliveryTabs = (
  deliveryId: string,
): ReadonlyArray<{ readonly tabId: string; readonly threadId: string }> => {
  const own = tabs.get(deliveryId);
  tabs.delete(deliveryId);
  return own === undefined ? [] : [...own].map(([tabId, threadId]) => ({ tabId, threadId }));
};
