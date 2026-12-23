// fwai: preview screenshots a group chat delivery took itself. The screenshot folder is shared by
// every thread here, so `fwai_chat_attach` may send only these files from it, never the owner's.

const DELIVERIES_REMEMBERED = 2_000;
const screenshots = new Map<string, Set<string>>();

export const rememberScreenshot = (deliveryId: string, path: string) => {
  const paths = screenshots.get(deliveryId) ?? new Set<string>();
  paths.add(path);
  screenshots.delete(deliveryId);
  screenshots.set(deliveryId, paths);
  for (const oldest of screenshots.keys()) {
    if (screenshots.size <= DELIVERIES_REMEMBERED) break;
    screenshots.delete(oldest);
  }
};

export const deliveryScreenshots = (deliveryId: string): ReadonlySet<string> =>
  screenshots.get(deliveryId) ?? new Set();

export const forgetScreenshots = (deliveryId: string) => {
  screenshots.delete(deliveryId);
};
