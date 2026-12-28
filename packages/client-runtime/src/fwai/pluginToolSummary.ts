// fwai: the grouped timeline line for calls to plugins' tools (`fwai_plugin_query`,
// `fwai_plugin_call`), which t3ToolSummary.ts calls from its one `plugin-tool` case.
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

export const fwaiPluginToolSummary = (count: number, done: boolean, resolve: M): string =>
  done
    ? resolve(
        msg`${plural(
          { count },
          {
            one: part`Used plugin tools ${{ count }} time`,
            other: part`Used plugin tools ${{ count }} times`,
          },
        )}`,
      )
    : resolve(
        msg`${plural(
          { count },
          {
            one: part`Tried to use plugin tools ${{ count }} time`,
            other: part`Tried to use plugin tools ${{ count }} times`,
          },
        )}`,
      );
