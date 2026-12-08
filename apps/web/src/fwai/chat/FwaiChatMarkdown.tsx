import ChatMarkdown from "../../components/ChatMarkdown";
import { useClientSettings } from "~/hooks/useSettings";
import { safeChatMarkdown } from "./fwaiChatMarkdownSafety";

/**
 * A group AI's reply as Markdown. It comes from someone else's computer: no raw HTML, no local
 * file links or environment, and nothing in it loads until clicked (see `safeChatMarkdown`).
 */
export function FwaiChatMarkdown(props: { readonly text: string }) {
  const math = useClientSettings((settings) => settings.mathRenderingEnabled);
  const safe = safeChatMarkdown(props.text, math);
  if (safe.kind === "plain") {
    return <div className="text-sm whitespace-pre-wrap wrap-anywhere">{safe.text}</div>;
  }
  return <ChatMarkdown text={safe.text} cwd={undefined} parseRawHtml={false} className="text-sm" />;
}
