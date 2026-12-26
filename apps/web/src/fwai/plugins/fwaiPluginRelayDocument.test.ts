import { describe, expect, it } from "vite-plus/test";

import {
  FWAI_PLUGIN_FRAME_SANDBOX,
  fwaiPluginRelayCsp,
  fwaiPluginRelayDocument,
} from "./fwaiPluginRelayDocument";

const signed =
  "https://env.example.com:3773/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html?t3-color-scheme=dark";

describe("plugin relay document", () => {
  it("sandboxes the plugin frame and lets it load only the signed document", () => {
    const html = fwaiPluginRelayDocument({ src: signed, token: "token-1", proof: "proof-1" });
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];

    // Self-navigation (location.href, <meta refresh>, a link) is a new frame load, checked
    // against frame-src: only this origin and path, whatever the query.
    expect(csp).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src https://env.example.com:3773/api/assets/eyJ2ZXJzaW9uIjoxfQ.c2ln/index.html;",
    );
    expect(FWAI_PLUGIN_FRAME_SANDBOX).toBe("allow-scripts allow-forms");
    expect(html).toContain(`frame.setAttribute("sandbox","allow-scripts allow-forms")`);
    expect(html).toContain(`frame.src=${JSON.stringify(signed)}`);
    // A blocked load ends the view instead of leaving the plugin running elsewhere.
    expect(html).toContain(`e.effectiveDirective==="frame-src")stop("blocked")`);
  });

  it("keeps a hostile URL from breaking out of the policy or the script", () => {
    const hostile = `https://env.example.com/api/assets/a;script-src *,x'/index.html?q="</script>`;
    expect(fwaiPluginRelayCsp(hostile)).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src https://env.example.com/api/assets/a%3Bscript-src%20*%2Cx%27/index.html;",
    );
    const html = fwaiPluginRelayDocument({ src: hostile, token: "t", proof: "p" });
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });
});
