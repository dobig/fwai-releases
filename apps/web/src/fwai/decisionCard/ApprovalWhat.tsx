// fwai: what an approval is for. A skill is named in one line, with what it says of itself, long and
// in English, folded under that; anything else is shown as it will run.
import { approvalSkillText } from "@t3tools/client-runtime/fwai/approval-reason";
import { useMessages } from "gt-react";
import type { ComponentProps } from "react";

import { ApprovalText } from "../../components/chat/ApprovalText";

export function ApprovalWhat({
  reason,
  ...text
}: ComponentProps<typeof ApprovalText> & { readonly reason: string | null | undefined }) {
  const skill = approvalSkillText(reason, useMessages());
  if (skill === null) return <ApprovalText {...text} />;
  return (
    <details>
      <summary className="cursor-pointer text-foreground wrap-anywhere">{skill}</summary>
      <div className="pt-1.5">
        <ApprovalText {...text} />
      </div>
    </details>
  );
}
