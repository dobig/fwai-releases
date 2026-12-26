import { describe, expect, it } from "vite-plus/test";

import { fwaiPluginLoadAllowed } from "./fwaiPluginNavigation";
import { fwaiPluginRelayDocument } from "./fwaiPluginRelayDocument";

const documentUrl =
  "https://env.example.com:3773/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html?t3-color-scheme=dark";
const allowed = {
  documentUrl,
  frameDomains: ["https://www.youtube.com", "https://*.maps.example"],
};

describe("plugin WebView loads", () => {
  // Android reports nested frames as top-level, so each case holds wherever the load happens.
  it.each([
    "about:blank",
    "about:srcdoc",
    "blob:https://env.example.com:3773/5d1c2b9e",
    "https://env.example.com:3773/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html?t3-color-scheme=light",
    "https://www.youtube.com/embed/abc",
    "https://tiles.maps.example/view",
  ])("lets %s through", (url) => {
    expect(fwaiPluginLoadAllowed(url, allowed)).toBe(true);
  });

  it.each([
    "https://evil.example/phish",
    "https://env.example.com:3773/api/assets/other/index.html",
    "https://env.example.com/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html",
    "http://www.youtube.com/embed/abc",
    "https://youtube.com.evil.example/",
    "https://maps.example/",
    "data:text/html,<script>1</script>",
    "javascript:alert(1)",
    "intent://scan#Intent;end",
  ])("blocks %s", (url) => {
    expect(fwaiPluginLoadAllowed(url, allowed)).toBe(false);
  });

  it("frames only the signed document from the relay", () => {
    const html = fwaiPluginRelayDocument({ src: documentUrl, secret: "s", proof: "p" });
    expect(html).toContain(
      `content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src https://env.example.com:3773/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html;"`,
    );
    expect(html).toContain(`frame.setAttribute("sandbox","allow-scripts allow-forms")`);
  });
});
