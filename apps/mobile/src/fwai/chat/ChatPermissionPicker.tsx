// fwai: the IAM-style permission picker on mobile: what is granted, one row each with a remove
// button where it can be removed, and "Add permission", a full-screen search with group and preset
// filters that also shows what is granted already. The AI grant editor and Settings → Chat's
// ceiling editor fill it; the rules live in client-runtime.
import { LegendList } from "@legendapp/list/react-native";
import {
  CHAT_BOT_PICKER_COPY,
  CHAT_BOT_PICKER_NO_FILTER,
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
  chatBotPickerRemoveLabel,
  chatBotPickerUnavailableText,
  chatBotPresetText,
} from "@t3tools/client-runtime/state/chat";
import type { FwaiPermissionId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Modal, Platform, type TextInputInstance, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import { cn } from "../../lib/cn";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { SearchField } from "../../components/ui/SearchField";
import { SheetHeader } from "../../components/ui/SheetHeader";

type Resolve = ReturnType<typeof useMessages>;

export interface PickerNote {
  readonly text: string;
  readonly warning: boolean;
}

export interface PickerGrantedRow {
  readonly id: FwaiPermissionId;
  readonly flags: ReadonlyArray<ChatBotGrantFlag>;
  readonly removable: boolean;
  /** Under it: why it is fixed, not in effect (a warning), or adds to the ceiling (a warning). */
  readonly notes?: ReadonlyArray<PickerNote>;
  /** Below the row, such as the MCP servers under `fwai.mcp.external`. */
  readonly extra?: ReactNode;
}

const flagsText = (flags: ReadonlyArray<ChatBotGrantFlag>, m: Resolve) =>
  flags.map((flag) => chatBotGrantFlagText(flag, m));

function resultDescription(result: ChatBotPickerResult, m: Resolve): string {
  return [
    result.id,
    ...flagsText(result.flags, m),
    ...(result.granted ? [m(CHAT_BOT_PICKER_COPY.granted)] : []),
    ...(result.tools.length > 0 ? [result.tools.join(", ")] : []),
    ...(result.unavailable === null ? [] : [chatBotPickerUnavailableText(result.unavailable, m)]),
  ].join(" · ");
}

/**
 * The search, full screen: each result one row, a tap adds it and it stays open for more. A
 * granted result says so; a tap on it goes back to the list.
 */
function AddPermissionSheet(props: {
  readonly search: (filter: ChatBotPickerFilter) => ReadonlyArray<ChatBotPickerResult>;
  readonly sections: ReadonlyArray<ChatBotGrantSectionId>;
  readonly granted: ReadonlyArray<PickerGrantedRow>;
  readonly onAdd: (id: FwaiPermissionId) => void;
  readonly onClose: () => void;
  readonly disabled: boolean;
}) {
  const m = useMessages();
  const searchRef = useRef<TextInputInstance | null>(null);
  const [filter, setFilterState] = useState<ChatBotPickerFilter>(CHAT_BOT_PICKER_NO_FILTER);
  const [added, setAdded] = useState<FwaiPermissionId | null>(null);
  const setFilter = (next: ChatBotPickerFilter) => {
    setFilterState(next);
    setAdded(null);
  };
  const active = chatBotPickerActive(filter);
  const results = active ? props.search(filter) : [];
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
  const sectionLabel =
    filter.section === null
      ? m(CHAT_BOT_PICKER_COPY.anySection)
      : chatBotGrantSectionTitle(filter.section, m);
  const presetLabel =
    filter.preset === null
      ? m(CHAT_BOT_PICKER_COPY.anyPreset)
      : chatBotPresetText(filter.preset, m).label;
  const chooseSection = () =>
    void Dialog.choose(m(CHAT_BOT_PICKER_COPY.filterSection), [
      {
        text: m(CHAT_BOT_PICKER_COPY.anySection),
        onPress: () => setFilter({ ...filter, section: null }),
      },
      ...props.sections.map((section) => ({
        text: chatBotGrantSectionTitle(section, m),
        onPress: () => setFilter({ ...filter, section }),
      })),
    ]);
  const choosePreset = () =>
    void Dialog.choose(m(CHAT_BOT_PICKER_COPY.filterPreset), [
      {
        text: m(CHAT_BOT_PICKER_COPY.anyPreset),
        onPress: () => setFilter({ ...filter, preset: null }),
      },
      ...CHAT_BOT_PRESETS.map((preset) => ({
        text: chatBotPresetText(preset, m).label,
        onPress: () => setFilter({ ...filter, preset }),
      })),
    ]);
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={props.onClose}
    >
      {/* A Modal is its own native hierarchy: measure its own safe area. */}
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <SheetHeader
              presentation="inline"
              title={m(CHAT_BOT_PICKER_COPY.addPermission)}
              onClose={props.onClose}
            />
            <View className="gap-3 px-4 pb-3">
              <SearchField
                inputRef={searchRef}
                accessibilityLabel={m(CHAT_BOT_PICKER_COPY.addPermission)}
                clearAccessibilityLabel={m(CHAT_COPY.clearSearch)}
                placeholder={m(CHAT_BOT_PICKER_COPY.searchPlaceholder)}
                value={filter.query}
                onChangeText={(query) => setFilter({ ...filter, query })}
              />
              <ListSection>
                {props.sections.length > 1 ? (
                  <View className="border-b border-separator">
                    <ListActionRow
                      icon="line.3.horizontal.decrease"
                      label={m(CHAT_BOT_PICKER_COPY.filterSection)}
                      detail={sectionLabel}
                      onPress={chooseSection}
                    />
                  </View>
                ) : null}
                <ListActionRow
                  icon="line.3.horizontal.decrease"
                  label={m(CHAT_BOT_PICKER_COPY.filterPreset)}
                  detail={presetLabel}
                  onPress={choosePreset}
                />
              </ListSection>
              {status === null ? null : (
                <Text
                  accessibilityLiveRegion="polite"
                  textRole="footnote"
                  className="px-2 text-foreground-muted"
                >
                  {status}
                </Text>
              )}
            </View>
            {results.length === 0 ? null : (
              // oxlint-disable-next-line t3code/require-registered-list-scroll -- the list fills its own modal sheet, below no registered header
              <LegendList
                data={results as Array<ChatBotPickerResult>}
                keyExtractor={(result) => result.id}
                estimatedItemSize={72}
                recycleItems
                className="flex-1"
                keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 32 }}
                renderItem={({ item }) => (
                  <View className="overflow-hidden border-b border-separator">
                    <ListActionRow
                      label={chatBotPermissionDescription(item.id, m)}
                      description={resultDescription(item, m)}
                      disabled={props.disabled || item.unavailable !== null}
                      onPress={() => {
                        if (item.granted) return props.onClose();
                        setAdded(item.id);
                        props.onAdd(item.id);
                      }}
                    />
                  </View>
                )}
              />
            )}
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}

export function PermissionPicker(props: {
  readonly granted: ReadonlyArray<PickerGrantedRow>;
  /** Above the list, such as how many are in effect. */
  readonly summary?: string;
  readonly search: (filter: ChatBotPickerFilter) => ReadonlyArray<ChatBotPickerResult>;
  readonly sections: ReadonlyArray<ChatBotGrantSectionId>;
  readonly onAdd: (id: FwaiPermissionId) => void;
  readonly onRemove: (id: FwaiPermissionId) => void;
  readonly disabled?: boolean;
}) {
  const m = useMessages();
  const disabled = props.disabled === true;
  const [adding, setAdding] = useState(false);
  return (
    <View className="gap-3">
      <ListSection
        {...(props.summary === undefined ? {} : { title: props.summary })}
        {...(props.granted.length === 0 ? { footer: m(CHAT_BOT_PICKER_COPY.noneGranted) } : {})}
      >
        {props.granted.map((row, index) => (
          <View
            key={row.id}
            className={cn(index < props.granted.length - 1 && "border-b border-separator")}
          >
            <View className="flex-row items-center bg-grouped-card pe-2">
              <View className="min-w-0 flex-1">
                <ListRowLayout
                  label={chatBotPermissionDescription(row.id, m)}
                  description={[row.id, ...flagsText(row.flags, m)].join(" · ")}
                  meta={(row.notes ?? []).map((note) => (
                    <Text
                      key={note.text}
                      textRole="footnote"
                      className={note.warning ? "text-warning-foreground" : "text-foreground-muted"}
                    >
                      {note.text}
                    </Text>
                  ))}
                />
              </View>
              {row.removable ? (
                <IconButton
                  icon="xmark.circle"
                  accessibilityLabel={chatBotPickerRemoveLabel(
                    chatBotPermissionDescription(row.id, m),
                    m,
                  )}
                  disabled={disabled}
                  onPress={() => props.onRemove(row.id)}
                />
              ) : null}
            </View>
            {row.extra}
          </View>
        ))}
      </ListSection>
      <ListSection>
        <ListActionRow
          icon="plus"
          label={m(CHAT_BOT_PICKER_COPY.addPermission)}
          disabled={disabled}
          onPress={() => setAdding(true)}
        />
      </ListSection>
      {adding ? (
        <AddPermissionSheet
          search={props.search}
          sections={props.sections}
          granted={props.granted}
          onAdd={props.onAdd}
          onClose={() => setAdding(false)}
          disabled={disabled}
        />
      ) : null}
    </View>
  );
}
