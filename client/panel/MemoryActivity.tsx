import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { dayName, journalSource, journalSummary } from "../../shared/activity";
import type { Bot } from "../../shared/bot";
import { memoryJournalRpc, memoryLogDeleteRpc, memoryLogRpc, memoryUndoRpc, type JournalRow } from "../../shared/rpc";
import { formatRelativeTime } from "../i18n/format";
import { translate, useI18n, useT } from "../i18n";
import { ToolCallDetailsContent } from "../chat/stream/details";
import { confirmDialog, errorText, MONO_FONT, MONO_PROPS } from "../native";
import { code, codeLine, ui } from "../typography";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, DrillRow, SheetActions } from "./controls";

type Colors = PanelProps["colors"];

const SHOWN = 20;
const DAYS = 14;
const journalKey = (botId: string) => ["paseo-bots", "memory-journal", botId];
const logKey = (botId: string) => ["paseo-bots", "memory-log", botId];

// OpenMausBot's memory "Changes" card and daily log, each browsed in a modal from the bot's Memory section.

export function useMemoryJournal(botId: string) {
  const journal = useRpc(memoryJournalRpc);
  return useQuery({ queryKey: journalKey(botId), queryFn: () => journal({ botId }), refetchInterval: 20_000 });
}

export function useDailyLog(botId: string) {
  const log = useRpc(memoryLogRpc);
  return useQuery({ queryKey: logKey(botId), queryFn: () => log({ botId }), refetchInterval: 30_000 });
}

/** Every change to the memory files, by the bot or by you; one opens with its diff and Undo. */
export function ChangesSheet({ colors, bot, onUndone, onClose }: { colors: Colors; bot: Bot; onUndone(): void; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const query = useMemoryJournal(bot.id);
  const undo = useRpc(memoryUndoRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<JournalRow | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = (query.data?.entries ?? []).slice(0, SHOWN);

  const revert = async (row: JournalRow) => {
    setBusy(true);
    try {
      await undo({ botId: bot.id, id: row.id });
      await queryClient.invalidateQueries({ queryKey: journalKey(bot.id) });
      onUndone();
      setOpen(null);
    } catch (error) {
      toast.error(translate(locale, "Couldn't undo: {{error}}", { error: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };

  if (open) {
    const file = open.file === "MEMORY.md" ? open.file : `memory/${open.file}`;
    return (
      <Modal title={journalSummary(open, bot.name, tr)} open onOpenChange={(value) => !value && !busy && onClose()}>
        <Modal.Content>
          <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{`${file} · ${formatRelativeTime(open.at, locale)} · ${journalSource(open, tr)}`}</Text>
          {open.diff ? (
            <ToolCallDetailsContent colors={colors} detail={{ type: "edit", filePath: file, unifiedDiff: open.diff }} maxHeight={420} />
          ) : (
            <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{open.kind === "deleted" ? tr("The file was deleted.") : tr("Too large to show.")}</Text>
          )}
          {!open.canUndo ? <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{tr("The earlier version was too large to keep, so this can't be undone.")}</Text> : null}
          <SheetActions>
            <Button colors={colors} variant="ghost" label={tr("Back")} disabled={busy} onPress={() => setOpen(null)} />
            <Button colors={colors} variant="default" label={busy ? tr("Undoing...") : tr("Undo")} disabled={!open.canUndo || busy} onPress={() => void revert(open)} />
          </SheetActions>
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <Modal title={tr("Memory changes")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{tr("Every change to the memory files, by the bot or by you. Undo puts a file back the way it was before that change.")}</Text>
        <SettingsCard>
          {rows.length === 0 ? <CardNote colors={colors} text={query.isLoading ? tr("Loading...") : tr("No changes yet")} loading={query.isLoading} /> : null}
          {rows.map((row) => (
            <DrillRow key={row.id} colors={colors} label={journalSummary(row, bot.name, tr)} hint={`${formatRelativeTime(row.at, locale)} · ${journalSource(row, tr)}`} onPress={() => setOpen(row)} />
          ))}
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

/** The bot's daily log, a day at a time; a day can be deleted. */
export function LogSheet({ colors, bot, onClose }: { colors: Colors; bot: Bot; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const query = useDailyLog(bot.id);
  const [open, setOpen] = useState<string | null>(null);
  const days = (query.data?.days ?? []).slice(0, DAYS);
  const now = new Date();

  if (open) return <LogDay colors={colors} bot={bot} day={open} onBack={() => setOpen(null)} onClose={onClose} />;
  return (
    <Modal title={tr("Daily log")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>
          {tr("After each finished turn the app adds a line: what the bot said and which tools it used. It isn't loaded into chats; the bot looks things up in it with search_chats.")}
        </Text>
        <SettingsCard>
          {days.length === 0 ? <CardNote colors={colors} text={query.isLoading ? tr("Loading...") : tr("No entries yet")} loading={query.isLoading} /> : null}
          {days.map((entry) => (
            <DrillRow key={entry.day} colors={colors} label={dayName(entry.day, now, tr)} hint={translate(locale, entry.lines === 1 ? "{{count}} entry" : "{{count}} entries", { count: entry.lines })} onPress={() => setOpen(entry.day)} />
          ))}
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function LogDay({ colors, bot, day, onBack, onClose }: { colors: Colors; bot: Bot; day: string; onBack(): void; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const log = useRpc(memoryLogRpc);
  const remove = useRpc(memoryLogDeleteRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const text = useQuery({ queryKey: [...logKey(bot.id), day], queryFn: () => log({ botId: bot.id, day }) });

  const destroy = async () => {
    const label = dayName(day, new Date(), tr);
    if (!(await confirmDialog({ title: tr("Delete log"), message: translate(locale, "Delete the log for {{label}}? This cannot be undone.", { label }), confirmLabel: tr("Delete"), destructive: true }))) return;
    try {
      await remove({ botId: bot.id, day });
      await queryClient.invalidateQueries({ queryKey: logKey(bot.id) });
      onBack();
    } catch (error) {
      toast.error(translate(locale, "Couldn't delete: {{error}}", { error: errorText(error) }));
    }
  };

  return (
    <Modal title={`memory/log/${day}.md`} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <View style={{ padding: 16, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, minHeight: 120 }}>
          {text.data ? (
            <Text selectable {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foreground }}>
              {text.data.text?.trim() || tr("This day's log is empty.")}
            </Text>
          ) : (
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          )}
        </View>
        <SheetActions leading={<Button colors={colors} variant="ghost" label={tr("Delete")} icon="Trash2" onPress={() => void destroy()} />}>
          <Button colors={colors} variant="default" label={tr("Back")} onPress={onBack} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
