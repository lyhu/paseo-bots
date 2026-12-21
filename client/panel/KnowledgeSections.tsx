import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { newPlaybookId, SOUL_MAX_BYTES, utf8Bytes, type Playbook } from "../../shared/bot";
import { parseTriggers } from "../../shared/playbooks";
import { memoryDeleteRpc, memoryListRpc, memoryReadRpc, memoryWriteRpc } from "../../shared/rpc";
import { useBotHost } from "../data";
import { confirmDialog, errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { LibraryPicker } from "./LibraryPicker";
import { Alert, Button, CardNote, DrillRow, FormTextArea, InputField, SectionLink, SectionMeta, SheetActions, TextAreaField } from "./controls";
import { ChangesSheet, LogSheet, useDailyLog, useMemoryJournal } from "./MemoryActivity";
import { translate, useI18n, useT } from "../i18n";

type Colors = PanelProps["colors"];

const kb = (bytes: number) => (bytes / 1000).toFixed(1);


function LocalOnly({ colors, what }: { colors: Colors; what: string }) {
  const { locale } = useI18n();
  return (
    <View style={{ marginBottom: 24 }}>
      <Alert colors={colors} description={translate(locale, "{{what}} live on the host that stores this bot, so they only apply while the bot runs there.", { what })} />
    </View>
  );
}

// ---------------------------------------------------------------- soul

/** Paseo's "Append system prompt": a row with Edit that opens a sheet with the text, Reset and Save. */
export function SoulSection({ colors, bot, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const [editing, setEditing] = useState(false);
  const bytes = utf8Bytes(bot.soul);
  return (
    <>
      <SettingsSection title={tr("Instructions")} info={tr("Comes right after the bot's identity in the system prompt and outranks memory and skills.")}>
        <SettingsCard>
          <SettingsAction label={tr("Standing instructions")} hint={tr("How the bot behaves in every chat")} actionLabel={tr("Edit")} onPress={() => setEditing(true)} />
          <SettingsRow
            label={tr("Size")}
            hint={bytes ? translate(locale, "{{size}} of {{max}} KB", { size: kb(bytes), max: SOUL_MAX_BYTES / 1000 }) : tr("Empty")}
            error={bytes > SOUL_MAX_BYTES ? translate(locale, "Over the {{max}} KB limit", { max: SOUL_MAX_BYTES / 1000 }) : null}
          />
        </SettingsCard>
      </SettingsSection>
      {editing ? (
        <SoulSheet
          colors={colors}
          saved={bot.soul}
          onClose={() => setEditing(false)}
          onSave={(soul) => {
            onPatch({ soul });
            setEditing(false);
          }}
        />
      ) : null}
    </>
  );
}

function SoulSheet({ colors, saved, onClose, onSave }: { colors: Colors; saved: string; onClose(): void; onSave(soul: string): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const [draft, setDraft] = useState(saved);
  const bytes = utf8Bytes(draft);
  const changed = draft !== saved;
  return (
    <Modal title={tr("Standing instructions")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <FormTextArea
          colors={colors}
          accessibilityLabel={tr("Standing instructions")}
          value={draft}
          onChangeText={setDraft}
          minHeight={320}
          placeholder={tr("You manage my email. Draft replies in my voice; never send without asking.")}
        />
        <SheetActions
          leading={
            <SectionMeta colors={colors} text={translate(locale, "{{size}} / {{max}} KB", { size: kb(bytes), max: SOUL_MAX_BYTES / 1000 })} tone={bytes > SOUL_MAX_BYTES ? "danger" : bytes > SOUL_MAX_BYTES * 0.8 ? "warning" : undefined} />
          }
        >
          <Button colors={colors} variant="ghost" label={tr("Reset")} disabled={!changed} onPress={() => setDraft(saved)} />
          <Button colors={colors} variant="default" label={tr("Save")} disabled={!changed || bytes > SOUL_MAX_BYTES} onPress={() => onSave(draft)} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------- skills

export function SkillsSection(props: PanelProps) {
  const tr = useT();
  const host = useBotHost(props.bot.hostId, props.localHost);
  return (
    <>
      {!host.isLocal ? <LocalOnly colors={props.colors} what={tr("Skills")} /> : null}
      <LibraryPicker {...props} kind="skill" title={tr("Skills")} info={tr("Switched-on skills are listed in the bot's prompt and read when a task needs them. Add and edit skills in Skills & Tools.")} />
    </>
  );
}

// ---------------------------------------------------------------- memory

const TOPIC_NAME = /^[A-Za-z0-9 ._-]+$/;
const MEMORY_LINES = 200;
const MEMORY_BYTES = 24_000;

export function MemorySection({ colors, bot, localHost }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const list = useRpc(memoryListRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"topic" | "changes" | "log" | null>(null);
  const files = useQuery({ queryKey: ["paseo-bots", "memory", bot.id], queryFn: () => list({ botId: bot.id }), refetchInterval: 20_000 });
  const journal = useMemoryJournal(bot.id);
  const log = useDailyLog(bot.id);
  const refresh = () =>
    Promise.all([queryClient.invalidateQueries({ queryKey: ["paseo-bots", "memory", bot.id] }), queryClient.invalidateQueries({ queryKey: ["paseo-bots", "memory-journal", bot.id] })]);

  const data = files.data;
  const mainMemory = data?.files.find((file) => !file.topic);
  const over = !!mainMemory && (mainMemory.lines > MEMORY_LINES || mainMemory.bytes > MEMORY_BYTES);
  const changes = journal.data?.entries.length ?? 0;
  const days = log.data?.days.length ?? 0;

  return (
    <>
      {!host.isLocal ? <LocalOnly colors={colors} what={tr("Memory files")} /> : null}
      {files.error ? <Alert colors={colors} variant="error" title={tr("Could not load memory")} description={errorText(files.error)} actionLabel={tr("Retry")} onAction={() => void files.refetch()} /> : null}
      <SettingsSection
        title={tr("Files")}
        info={tr("The bot updates these itself as it learns; edit them to correct or add facts. MEMORY.md is loaded into every chat, topic files are read on demand.")}
        trailing={<SectionLink colors={colors} label={tr("New topic file")} onPress={() => setSheet("topic")} />}
      >
        <SettingsCard>
          {(data?.files ?? [{ name: "MEMORY.md", bytes: 0, lines: 0, topic: false }]).map((file) => (
            <DrillRow
              key={file.name}
              colors={colors}
              label={file.topic ? `memory/${file.name}` : file.name}
              hint={!data ? tr("Loading...") : file.topic ? translate(locale, "{{lines}} lines · {{size}} KB", { lines: file.lines, size: kb(file.bytes) }) : translate(locale, "{{injected}} of {{max}} lines · {{size}} of {{maxSize}} KB loaded into every chat", { injected: data.injectedLines, max: MEMORY_LINES, size: kb(data.injectedBytes), maxSize: MEMORY_BYTES / 1000 })}
              error={!file.topic && over ? tr("Over the budget, so the end is left out") : null}
              hintLines={2}
              onPress={() => setOpen(file.name)}
            />
          ))}
          {data ? (
            <SettingsAction
              label={tr("Folder")}
              hint={data.folder.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
              actionLabel={tr("Copy")}
              onPress={() => void copyText(data.folder).then(() => toast.show(tr("Path copied"), { variant: "success" }))}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={tr("Activity")}>
        <SettingsCard>
          <DrillRow colors={colors} label={tr("Changes")} hint={journal.isLoading ? tr("Loading...") : changes ? translate(locale, changes === 1 ? "{{count}} change, with undo" : "{{count}} changes, with undo", { count: changes }) : tr("No changes yet")} onPress={() => setSheet("changes")} />
          <DrillRow colors={colors} label={tr("Daily log")} hint={log.isLoading ? tr("Loading...") : days ? translate(locale, days === 1 ? "{{count}} day" : "{{count}} days", { count: days }) : tr("No entries yet")} onPress={() => setSheet("log")} />
        </SettingsCard>
      </SettingsSection>
      {sheet === "topic" ? (
        <TopicSheet
          colors={colors}
          botId={bot.id}
          onClose={() => setSheet(null)}
          onCreated={(name) => {
            setSheet(null);
            setOpen(name);
            void refresh();
          }}
        />
      ) : null}
      {sheet === "changes" ? <ChangesSheet colors={colors} bot={bot} onUndone={() => void refresh()} onClose={() => setSheet(null)} /> : null}
      {sheet === "log" ? <LogSheet colors={colors} bot={bot} onClose={() => setSheet(null)} /> : null}
      {open ? <MemorySheet colors={colors} botId={bot.id} name={open} onChanged={() => void refresh()} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

/** A new topic file: its name, then it opens to write in. */
function TopicSheet({ colors, botId, onClose, onCreated }: { colors: Colors; botId: string; onClose(): void; onCreated(name: string): void }) {
  const tr = useT();
  const write = useRpc(memoryWriteRpc);
  const toast = useToast();
  const [topic, setTopic] = useState("");
  const name = topic.trim().replace(/\.md$/, "");
  const [creating, setCreating] = useState(false);
  const createLock = useRef(false);
  const error = name && (!TOPIC_NAME.test(name) || name.length > 252) ? tr("Use up to 252 letters, numbers, spaces, dots and dashes") : null;
  const create = () => {
    if (createLock.current) return;
    createLock.current = true; setCreating(true);
    void write({ botId, name: `${name}.md`, text: `# ${name}\n`, expectedRevision: null })
      .then(() => onCreated(`${name}.md`))
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => { createLock.current = false; setCreating(false); });
  };
  return (
    <Modal title={tr("New topic file")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <InputField colors={colors} label={tr("Name")} hint={tr("Letters, numbers, spaces, dots and dashes")} error={error} initialValue="" placeholder="projects" onChangeText={setTopic} />
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="ghost" label={tr("Cancel")} onPress={onClose} />
          <Button colors={colors} variant="default" label={tr("Create")} loading={creating} disabled={!name || !!error || creating} onPress={create} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

/** One memory file in a sheet. Closing with unsaved edits asks before discarding them. */
function MemorySheet({ colors, botId, name, onChanged, onClose }: { colors: Colors; botId: string; name: string; onChanged(): void; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const read = useRpc(memoryReadRpc);
  const write = useRpc(memoryWriteRpc);
  const remove = useRpc(memoryDeleteRpc);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const operationLock = useRef(false);
  const topic = name !== "MEMORY.md";
  const label = topic ? `memory/${name}` : name;
  const dirty = text !== null && text !== saved;

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void read({ botId, name })
      .then(({ text: loaded, revision, readOnly }) => {
        if (cancelled) return;
        setReadOnly(readOnly === true);
        setText(loaded);
        setSaved(loaded);
        setRevision(revision);
      })
      .catch((error: unknown) => { if (!cancelled) setLoadError(errorText(error)); });
    return () => {
      cancelled = true;
    };
  }, [botId, name, read, retry]);

  const close = async () => {
    if (dirty && !(await confirmDialog({ title: tr("Discard changes"), message: translate(locale, "Discard your changes to {{label}}?", { label }), confirmLabel: tr("Discard"), destructive: true }))) return;
    onClose();
  };

  const save = async () => {
    if (text === null || operationLock.current) return;
    operationLock.current = true;
    setSaving(true);
    try {
      await write({ botId, name, text, expectedRevision: revision });
      setSaved(text);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      operationLock.current = false;
      setSaving(false);
    }
  };

  const destroy = async () => {
    if (text === null || operationLock.current) return;
    operationLock.current = true;
    try {
      const confirmed = await confirmDialog({ title: tr("Delete topic file"), message: translate(locale, "Delete {{label}}? You can restore it from Memory → Changes.", { label }), confirmLabel: tr("Delete"), destructive: true });
      if (!confirmed) return;
      setSaving(true);
      await remove({ botId, name, expectedRevision: revision });
      onChanged(); onClose();
    } catch (error) { toast.error(errorText(error)); }
    finally { operationLock.current = false; setSaving(false); }
  };

  return (
    <Modal title={label} open onOpenChange={(value) => !value && void close()}>
      <Modal.Content>
        {loadError ? <Alert colors={colors} variant="error" title={tr("Could not read memory")} description={loadError} actionLabel={tr("Retry")} onAction={() => setRetry((value) => value + 1)} /> : text === null ? (
          <SettingsCard>
            <View style={{ minHeight: 320, alignItems: "center", justifyContent: "center" }}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          </SettingsCard>
        ) : (
          <FormTextArea colors={colors} monospace editable={!readOnly} accessibilityLabel={translate(locale, "{{label}} contents", { label })} value={text} onChangeText={setText} minHeight={320} placeholder={tr("- Prefers short replies\n- Works Mon-Fri, CET")} />
        )}
        {readOnly ? (
          <SheetActions leading={<SectionMeta colors={colors} text={tr("Read-only")} />}>
            <Button colors={colors} variant="ghost" label={tr("Close")} onPress={onClose} />
          </SheetActions>
        ) : (
          <SheetActions leading={topic ? <Button colors={colors} variant="ghost" label={tr("Delete")} icon="Trash2" disabled={saving || text === null} onPress={() => void destroy()} /> : null}>
            <Button colors={colors} variant="ghost" label={tr("Reset")} disabled={!dirty || saving} onPress={() => setText(saved)} />
            <Button colors={colors} variant="default" label={saving ? tr("Saving...") : tr("Save")} disabled={!dirty || saving} onPress={() => void save()} />
          </SheetActions>
        )}
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------- playbooks

/** OpenMausBot's playbooks: step-by-step guidance a chat gets when its first message mentions a trigger. */
export function PlaybooksSection({ colors, bot, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const [editing, setEditing] = useState<Playbook | "new" | null>(null);
  const save = (playbook: Playbook) => {
    onPatch({ playbooks: bot.playbooks.some((entry) => entry.id === playbook.id) ? bot.playbooks.map((entry) => (entry.id === playbook.id ? playbook : entry)) : [...bot.playbooks, playbook] });
    setEditing(null);
  };
  const remove = async (playbook: Playbook) => {
    if (!(await confirmDialog({ title: tr("Delete playbook"), message: translate(locale, 'Delete "{{name}}"? This cannot be undone.', { name: playbook.name }), confirmLabel: tr("Delete"), destructive: true }))) return;
    onPatch({ playbooks: bot.playbooks.filter((entry) => entry.id !== playbook.id) });
    setEditing(null);
  };
  return (
    <>
      <SettingsSection
        title={tr("Playbooks")}
        info={tr("Steps for a kind of job. A chat gets a playbook when its first message mentions one of the playbook's trigger words, up to three at a time.")}
        trailing={<SectionLink colors={colors} label={tr("New playbook")} onPress={() => setEditing("new")} />}
      >
        <SettingsCard>
          {bot.playbooks.length === 0 ? <CardNote colors={colors} text={tr("No playbooks yet")} /> : null}
          {bot.playbooks.map((playbook) => (
            <DrillRow
              key={playbook.id}
              colors={colors}
              label={playbook.name || tr("Untitled playbook")}
              hint={playbook.triggers.length ? translate(locale, "When a chat mentions {{triggers}}", { triggers: playbook.triggers.join(", ") }) : tr("No trigger words, so no chat gets it")}
              onPress={() => setEditing(playbook)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>
      {editing ? <PlaybookSheet colors={colors} playbook={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSave={save} onDelete={editing === "new" ? undefined : () => void remove(editing)} /> : null}
    </>
  );
}

function PlaybookSheet({ colors, playbook, onClose, onSave, onDelete }: { colors: Colors; playbook: Playbook | null; onClose(): void; onSave(playbook: Playbook): void; onDelete?: () => void }) {
  const tr = useT();
  const [name, setName] = useState(playbook?.name ?? "");
  const [triggers, setTriggers] = useState(playbook?.triggers.join(", ") ?? "");
  const [instructions, setInstructions] = useState(playbook?.instructions ?? "");
  const parsed = parseTriggers(triggers);
  const canSave = !!name.trim() && parsed.length > 0 && !!instructions.trim();
  return (
    <Modal title={playbook ? tr("Edit playbook") : tr("New playbook")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={tr("Name")} initialValue={name} placeholder={tr("Month-end close")} onChangeText={setName} />
            <InputField colors={colors} label={tr("Trigger words")} hint={tr("Comma-separated words or phrases")} initialValue={triggers} placeholder={tr("month end, close the books")} onChangeText={setTriggers} />
            <TextAreaField colors={colors} label={tr("Steps")} hint={tr("Markdown. The bot follows these when a chat matches.")} value={instructions} onChangeText={setInstructions} minHeight={240} placeholder={tr("1. Export last month's transactions.\n2. Reconcile them against the bank statement.\n3. ...")} />
          </SettingsCard>
        </View>
        <SheetActions leading={onDelete ? <Button colors={colors} variant="ghost" label={tr("Delete")} icon="Trash2" onPress={onDelete} /> : null}>
          <Button colors={colors} variant="ghost" label={tr("Cancel")} onPress={onClose} />
          <Button
            colors={colors}
            variant="default"
            label={tr("Save")}
            disabled={!canSave}
            onPress={() => onSave({ id: playbook?.id ?? newPlaybookId(), name: name.trim().slice(0, 80), triggers: parsed, instructions })}
          />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
