// fwai: the IAM-style permission picker on web and desktop: what is granted, one row each
// with a remove button where it can be removed, and a search with group and preset filters that
// adds one more and shows what is granted already. The AI grant editor and Settings → Chat's
// ceiling editor fill it; the rules live in client-runtime.
import {
  CHAT_BOT_PICKER_COPY,
  CHAT_BOT_PICKER_NO_FILTER,
  CHAT_BOT_PICKER_PAGE,
  CHAT_BOT_PRESETS,
  CHAT_COPY,
  type ChatBotGrantFlag,
  type ChatBotGrantSectionId,
  type ChatBotPickerFilter,
  type ChatBotPickerResult,
  chatBotGrantFlagText,
  chatBotGrantSectionTitle,
  chatBotPermissionDescription,
  chatBotPickerActive,
  chatBotPickerAddedText,
  chatBotPickerPresetFilterText,
  chatBotPickerRemoveLabel,
  chatBotPickerShowMoreText,
  chatBotPickerUnavailableText,
  chatBotPresetText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatBotPreset, FwaiPermissionId } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { SearchIcon, XIcon } from "lucide-react";
import { type ReactNode, useId, useRef, useState } from "react";

import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";

export interface PickerGrantedRow {
  readonly id: FwaiPermissionId;
  readonly flags: ReadonlyArray<ChatBotGrantFlag>;
  readonly removable: boolean;
  /** The notes under it: why it is fixed, not in effect, or adds to the ceiling. */
  readonly notes?: ReactNode;
  /** Below the row, such as the MCP servers under `fwai.mcp.external`. */
  readonly extra?: ReactNode;
}

function Flags(props: { readonly flags: ReadonlyArray<ChatBotGrantFlag> }) {
  const m = useMessages();
  if (props.flags.length === 0) return null;
  return (
    <span className="ms-1.5 inline-flex flex-wrap gap-1 align-middle">
      {props.flags.map((flag) => (
        <Badge key={flag} size="sm" variant={flag === "high" ? "warning" : "outline"}>
          {chatBotGrantFlagText(flag, m)}
        </Badge>
      ))}
    </span>
  );
}

function PermissionText(props: { readonly id: FwaiPermissionId; readonly muted?: boolean }) {
  const m = useMessages();
  return (
    <span className={props.muted === true ? "text-muted-foreground" : undefined}>
      <code className="me-2 font-mono text-xs text-muted-foreground">{props.id}</code>
      {chatBotPermissionDescription(props.id, m)}
    </span>
  );
}

function ShowMore(props: { readonly hidden: number; readonly onClick: () => void }) {
  const m = useMessages();
  if (props.hidden <= 0) return null;
  return (
    <Button size="compact" variant="ghost-muted" className="self-start" onClick={props.onClick}>
      {chatBotPickerShowMoreText(props.hidden, m)}
    </Button>
  );
}

const ANY = "any";

export function PermissionPicker(props: {
  readonly granted: ReadonlyArray<PickerGrantedRow>;
  /** Above the list, such as how many are in effect. */
  readonly summary?: ReactNode;
  readonly search: (filter: ChatBotPickerFilter) => ReadonlyArray<ChatBotPickerResult>;
  readonly sections: ReadonlyArray<ChatBotGrantSectionId>;
  readonly onAdd: (id: FwaiPermissionId) => void;
  readonly onRemove: (id: FwaiPermissionId) => void;
  readonly disabled?: boolean;
  /** What the rows carry as `data-*`: `data-chat-bot-permission` or `data-chat-bot-ceiling-permission`. */
  readonly rowAttribute: "data-chat-bot-permission" | "data-chat-bot-ceiling-permission";
}) {
  const m = useMessages();
  const searchId = useId();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const grantedRef = useRef<HTMLUListElement | null>(null);
  const addRef = useRef<HTMLDivElement | null>(null);
  const scrollFrame = useRef<number | null>(null);
  const disabled = props.disabled === true;
  const [filter, setFilter] = useState<ChatBotPickerFilter>(CHAT_BOT_PICKER_NO_FILTER);
  const [allResults, setAllResults] = useState(false);
  const [added, setAdded] = useState<FwaiPermissionId | null>(null);
  const changeFilter = (next: ChatBotPickerFilter) => {
    setFilter(next);
    setAllResults(false);
    setAdded(null);
    // In a dialog the results start below the fold: once, as the search starts, bring the search
    // box to the top so what it finds shows under it; later keystrokes leave the scroll alone.
    if (!chatBotPickerActive(filter) && chatBotPickerActive(next)) {
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = requestAnimationFrame(() => {
        scrollFrame.current = null;
        addRef.current?.scrollIntoView({ block: "start" });
      });
    }
  };
  const active = chatBotPickerActive(filter);
  const results = active ? props.search(filter) : [];
  const shown = allResults ? results : results.slice(0, CHAT_BOT_PICKER_PAGE);
  // Only once it is in the list: a high-risk add waits for its confirmation, and may be cancelled.
  const addedNow = added !== null && props.granted.some((row) => row.id === added) ? added : null;
  const status = !active
    ? null
    : results.length === 0
      ? m(CHAT_BOT_PICKER_COPY.noResults)
      : addedNow !== null
        ? chatBotPickerAddedText(addedNow, m)
        : results.every((result) => result.granted)
          ? m(CHAT_BOT_PICKER_COPY.allGranted)
          : null;
  const rowOf = (id: FwaiPermissionId) =>
    grantedRef.current?.querySelector<HTMLElement>(`[${props.rowAttribute}="${id}"]`) ?? null;
  // After the list re-renders: the row's remove button, or the row itself.
  const focusRow = (id: FwaiPermissionId | undefined) =>
    requestAnimationFrame(() => {
      const row = id === undefined ? null : rowOf(id);
      if (row === null) return searchRef.current?.focus();
      row.scrollIntoView({ block: "nearest" });
      (row.querySelector<HTMLElement>("[data-chat-bot-permission-remove]") ?? row).focus();
    });
  const add = (id: FwaiPermissionId) => {
    setAdded(id);
    props.onAdd(id);
    // A high-risk add opens its confirmation, which keeps the focus.
    requestAnimationFrame(() => {
      if (document.querySelector('[role="alertdialog"]') === null) searchRef.current?.focus();
    });
  };
  const remove = (id: FwaiPermissionId) => {
    const index = props.granted.findIndex((row) => row.id === id);
    const next = props.granted.slice(index + 1).find((row) => row.removable);
    props.onRemove(id);
    focusRow(next?.id);
  };
  const sectionLabel = (section: string) =>
    section === ANY
      ? m(CHAT_BOT_PICKER_COPY.anySection)
      : chatBotGrantSectionTitle(section as ChatBotGrantSectionId, m);
  const presetLabel = (preset: string) =>
    preset === ANY
      ? m(CHAT_BOT_PICKER_COPY.anyPreset)
      : chatBotPresetText(preset as ChatBotPreset, m).label;
  return (
    <div className="flex flex-col gap-3" data-chat-bot-permission-picker="">
      <div className="flex flex-col gap-1">
        {props.summary}
        {props.granted.length === 0 ? (
          <p className="text-xs text-muted-foreground">{m(CHAT_BOT_PICKER_COPY.noneGranted)}</p>
        ) : (
          <ul
            ref={grantedRef}
            aria-label={m(CHAT_BOT_PICKER_COPY.grantedList)}
            className="flex max-h-96 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border"
            data-chat-bot-permissions-granted=""
          >
            {props.granted.map((row) => (
              <li
                key={row.id}
                {...{ [props.rowAttribute]: row.id }}
                tabIndex={-1}
                className="px-3 py-1.5 outline-none focus:bg-accent"
              >
                <div className="flex items-start gap-2 text-sm">
                  <span className="min-w-0 flex-1">
                    <PermissionText id={row.id} />
                    <Flags flags={row.flags} />
                    {row.notes}
                  </span>
                  {row.removable ? (
                    <Button
                      size="icon-sm"
                      variant="ghost-destructive"
                      aria-label={chatBotPickerRemoveLabel(
                        chatBotPermissionDescription(row.id, m),
                        m,
                      )}
                      data-chat-bot-permission-remove=""
                      disabled={disabled}
                      onClick={() => remove(row.id)}
                    >
                      <XIcon aria-hidden />
                    </Button>
                  ) : null}
                </div>
                {row.extra}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div ref={addRef} className="flex flex-col gap-1.5">
        <label htmlFor={searchId} className="text-xs font-medium text-muted-foreground">
          {m(CHAT_BOT_PICKER_COPY.addPermission)}
        </label>
        <div className="flex items-center gap-2">
          <SearchIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            ref={searchRef}
            id={searchId}
            type="search"
            value={filter.query}
            disabled={disabled}
            placeholder={m(CHAT_BOT_PICKER_COPY.searchPlaceholder)}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => changeFilter({ ...filter, query: event.currentTarget.value })}
            onKeyDown={(event) => {
              // Inside a form or a dialog: Enter does not submit, Escape clears before it closes.
              if (event.key === "Enter") event.preventDefault();
              if (event.key === "Escape" && filter.query !== "") {
                event.preventDefault();
                event.stopPropagation();
                changeFilter({ ...filter, query: "" });
              }
            }}
          />
          {filter.query === "" ? null : (
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={m(CHAT_COPY.clearSearch)}
              disabled={disabled}
              onClick={() => {
                changeFilter({ ...filter, query: "" });
                searchRef.current?.focus();
              }}
            >
              <XIcon aria-hidden />
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {props.sections.length > 1 ? (
            <Select
              value={filter.section ?? ANY}
              disabled={disabled}
              onValueChange={(value) =>
                changeFilter({
                  ...filter,
                  section:
                    value === null || value === ANY ? null : (value as ChatBotGrantSectionId),
                })
              }
            >
              <SelectTrigger
                aria-label={m(CHAT_BOT_PICKER_COPY.filterSection)}
                size="sm"
                className="w-auto"
              >
                <SelectValue>{sectionLabel(filter.section ?? ANY)}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {[ANY, ...props.sections].map((section) => (
                  <SelectItem key={section} value={section}>
                    {sectionLabel(section)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          ) : null}
          <Select
            value={filter.preset ?? ANY}
            disabled={disabled}
            onValueChange={(value) =>
              changeFilter({
                ...filter,
                preset: value === null || value === ANY ? null : (value as ChatBotPreset),
              })
            }
          >
            <SelectTrigger
              aria-label={m(CHAT_BOT_PICKER_COPY.filterPreset)}
              size="sm"
              className="w-auto"
            >
              <SelectValue>
                {chatBotPickerPresetFilterText(presetLabel(filter.preset ?? ANY), m)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {[ANY, ...CHAT_BOT_PRESETS].map((preset) => (
                <SelectItem key={preset} value={preset}>
                  {presetLabel(preset)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        {/* Always mounted, so the status line is a live region before the first search. */}
        <div
          className={active ? "flex flex-col gap-1.5" : undefined}
          data-chat-bot-permission-results=""
        >
          <p
            role="status"
            className="text-xs text-muted-foreground empty:hidden"
            data-chat-bot-permission-status=""
            {...(results.length === 0 && active
              ? { "data-chat-bot-permission-no-results": "" }
              : {})}
          >
            {status}
          </p>
          {results.length === 0 ? null : (
            <>
              <ul
                className="flex max-h-72 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border"
                aria-label={m(CHAT_BOT_PICKER_COPY.addPermission)}
              >
                {shown.map((result) => (
                  <li
                    key={result.id}
                    data-chat-bot-permission-result={result.id}
                    {...(result.granted ? { "data-chat-bot-permission-result-granted": "" } : {})}
                  >
                    <button
                      type="button"
                      className="flex w-full flex-col items-start px-3 py-1.5 text-left text-sm not-disabled:hover:bg-accent disabled:cursor-not-allowed"
                      disabled={disabled || result.unavailable !== null}
                      onClick={() => (result.granted ? focusRow(result.id) : add(result.id))}
                    >
                      <span>
                        <PermissionText
                          id={result.id}
                          muted={result.granted || result.unavailable !== null}
                        />
                        <Flags flags={result.flags} />
                        {result.granted ? (
                          <>
                            <Badge size="sm" variant="secondary" className="ms-1.5 align-middle">
                              {m(CHAT_BOT_PICKER_COPY.granted)}
                            </Badge>
                            <span className="ms-1.5 text-xs text-muted-foreground">
                              {m(CHAT_BOT_PICKER_COPY.showGranted)}
                            </span>
                          </>
                        ) : null}
                      </span>
                      {result.tools.length > 0 ? (
                        <span className="font-mono text-xs text-muted-foreground">
                          {result.tools.join(", ")}
                        </span>
                      ) : null}
                      {result.unavailable === null ? null : (
                        <span
                          className="text-xs text-muted-foreground"
                          data-chat-bot-permission-unavailable={result.unavailable}
                        >
                          {chatBotPickerUnavailableText(result.unavailable, m)}
                        </span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
              {allResults ? null : (
                <ShowMore
                  hidden={results.length - shown.length}
                  onClick={() => setAllResults(true)}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
