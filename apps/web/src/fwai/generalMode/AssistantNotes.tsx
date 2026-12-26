// fwai: the owner's notes in general mode's Settings → Agent (dobig/fwai_code#831).
import { PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { SettingsRow } from "../../components/settings/settingsLayout";
import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";

/** Shown while the assistant is on, and for as long as there are notes to save. */
export function AssistantNotes(props: {
  readonly enabled: boolean;
  /** Null until the computer's settings are read. */
  readonly stored: string | null;
  readonly draft: string | null;
  readonly busy: boolean;
  readonly onDraft: (next: string) => void;
  readonly onSave: () => void;
}) {
  const gt = useGT();
  const { draft, stored } = props;
  const unsaved = draft !== null && draft !== stored;
  if (stored === null || !(props.enabled || unsaved)) return null;
  return (
    <SettingsRow
      title={<T>Notes for your assistant</T>}
      description={<T>What you are responsible for, and what it must not share.</T>}
    >
      <div className="py-2">
        <Textarea
          aria-label={gt`Notes for your assistant`}
          maxLength={PERSONAL_AGENT_INSTRUCTIONS_MAX_LENGTH}
          value={draft ?? stored}
          onChange={(event) => props.onDraft(event.target.value)}
        />
      </div>
      {unsaved ? (
        <div className="flex justify-end pb-2">
          <Button size="sm" disabled={props.busy} onClick={props.onSave}>
            {gt({ context: "verb, saves the text above" })`Save`}
          </Button>
        </div>
      ) : null}
    </SettingsRow>
  );
}
