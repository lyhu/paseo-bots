import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { isActiveDispatch, linkLabel, type Activity, type Dispatch, type ProjectLink } from "../../shared/projects";
import { projectsDiscoverRpc, projectsLinkRpc, projectsListRpc, projectsUnlinkRpc, projectsUpdateRpc, projectsVerifyRpc, type ProjectCandidateRow } from "../../shared/rpc";
import { useBotHost } from "../data";
import { formatRelativeTime } from "../i18n/format";
import { translate, useI18n, useT } from "../i18n";
import { confirmDialog, errorText } from "../native";
import { ui } from "../typography";
import type { PanelProps } from "./BotPanel";
import { Alert, Button, CardNote, DrillRow, InputField, SectionLink, SheetActions, StatusBadge, Switch, TextAreaField, type BadgeVariant } from "./controls";

type Colors = PanelProps["colors"];

const listKey = (botId: string) => ["paseo-bots", "projects", botId];

const STATUS_VARIANT: Record<ProjectLink["status"], BadgeVariant> = { ok: "success", offline: "warning", missing: "error", unverified: "muted" };
const STATE_VARIANT: Partial<Record<Dispatch["state"], BadgeVariant>> = { done: "success", running: "muted", dispatched: "muted", needs_input: "warning", host_offline: "warning", unknown: "warning", failed: "error", lost: "error", interrupted: "error" };

/**
 * 项目：Bot 负责的项目副本（可在任意已注册主机上）、它派出的 Agent 和项目里发生的事。
 * 数据都在插件所在主机上，所以只有本机 Bot 才有。
 */
export function ProjectsSection({ colors, bot, localHost, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const list = useRpc(projectsListRpc);
  const query = useQuery({ queryKey: listKey(bot.id), queryFn: () => list({ botId: bot.id }), refetchInterval: 15_000, enabled: host.isLocal });
  const [open, setOpen] = useState<string | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [finding, setFinding] = useState(false);

  if (!host.isLocal) return <Alert colors={colors} title={tr("Projects belong to bots on this host")} description={tr("Project links, remote agents and their memory are kept by the host the plugin runs on.")} />;

  const links = query.data?.links ?? [];
  const dispatches = (query.data?.dispatches ?? []).slice().reverse();
  const activity = query.data?.activity ?? [];
  const active = dispatches.filter((row) => isActiveDispatch(row.state));
  const recent = dispatches.filter((row) => !isActiveDispatch(row.state)).filter((row, index) => index < 8 || row.notices.some((notice) => notice.orphaned));
  const selected = dispatches.find((row) => row.id === agent);
  const openLink = links.find((link) => link.id === open) ?? null;

  return (
    <>
      <SettingsSection
        title={tr("Linked projects")}
        info={tr("Copies of the bot's project on any Paseo host (dev, test, prod...). The bot starts agents in them, and what it learns about each copy goes into its memory.")}
        trailing={<SectionLink colors={colors} icon="Search" label={tr("Find projects")} onPress={() => setFinding(true)} />}
      >
        <SettingsCard>
          {query.error ? <Alert colors={colors} variant="error" description={errorText(query.error)} actionLabel={tr("Retry")} onAction={() => void query.refetch()} /> : null}
          {!query.error && links.length === 0 ? <CardNote colors={colors} loading={query.isLoading} text={query.isLoading ? tr("Loading...") : tr("No linked projects yet. Find projects, or ask the bot to link its project.")} /> : null}
          {links.map((link) => (
            <DrillRow
              key={link.id}
              colors={colors}
              label={linkLabel(link)}
              hint={[link.hostLabel || link.serverId, link.rootPath, link.purpose].filter(Boolean).join(" · ")}
              trailing={<StatusBadge colors={colors} label={translate(locale, statusLabel(link.status))} variant={STATUS_VARIANT[link.status]} />}
              onPress={() => setOpen(link.id)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={tr("Remote agents")} info={tr("Agents the bot started in its projects. Reports come back to the chat that started them.")}>
        <SettingsCard>
          {query.data && active.length + recent.length === 0 ? <CardNote colors={colors} text={tr("No agents yet")} /> : null}
          {[...active, ...recent].map((row) => (
            <DrillRow
              key={row.id}
              colors={colors}
              label={row.title}
              hint={[`${row.projectName || "?"}@${row.env || row.hostLabel}`, formatRelativeTime(row.updatedAt, locale), row.pendingPermission?.title, row.stateReason || row.lastReply].filter(Boolean).join(" · ")}
              hintLines={2}
              error={row.notices.some((notice) => notice.orphaned) ? tr("Report could not reach the original chat") : null}
              trailing={<StatusBadge colors={colors} label={row.state.replace("_", " ")} variant={STATE_VARIANT[row.state] ?? "muted"} />}
              onPress={() => setAgent(row.id)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={tr("Project activity")} info={tr("Activity in linked projects from the bot, the settings panel, or people working directly on the hosts. It also goes into the bot's daily log and project memory.")}>
        <SettingsCard>
          {query.data && activity.length === 0 ? <CardNote colors={colors} text={tr("Nothing recorded yet")} /> : null}
          {activity.slice(0, 15).map((entry) => (
            <ActivityRow key={entry.id} colors={colors} entry={entry} />
          ))}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={tr("Fleet admin")} info={tr("A fleet admin (like the Bot Builder) sees every host, creates projects and workspaces anywhere, and links projects to other bots.")}>
        <SettingsCard>
          <SettingsRow label={tr("Fleet admin")} hint={tr("Manage projects on every host and for other bots")}>
            <Switch colors={colors} label={tr("Fleet admin")} value={bot.fleetAdmin === true} onValueChange={(on) => onPatch({ fleetAdmin: on ? true : undefined })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {selected ? (
        <Modal title={selected.title} open onOpenChange={(value) => !value && setAgent(null)}>
          <Modal.Content>
            <Text selectable style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{[selected.hostLabel || selected.serverId, selected.workspaceName, selected.id, selected.agentId, selected.state].filter(Boolean).join(" · ")}</Text>
            {selected.pendingPermission ? <Alert colors={colors} variant="warning" description={selected.pendingPermission.id ? `${selected.pendingPermission.title} [request ${selected.pendingPermission.id}]` : selected.pendingPermission.title} /> : null}
            {selected.stateReason ? <Alert colors={colors} description={selected.stateReason} /> : null}
            {selected.lastReply ? <Text selectable style={{ fontSize: ui(14), color: colors.foreground }}>{selected.lastReply}</Text> : null}
            {selected.notices.filter((notice) => notice.orphaned).map((notice) => (
              <Alert key={notice.messageId} colors={colors} variant="warning" title={tr("Report could not reach the original chat")} description={notice.text} />
            ))}
          </Modal.Content>
        </Modal>
      ) : null}
      {openLink ? <LinkSheet key={openLink.id} colors={colors} link={openLink} active={active.some((row) => row.linkId === openLink.id)} onClose={() => setOpen(null)} /> : null}
      {finding ? <FindSheet colors={colors} botId={bot.id} linked={links} onClose={() => setFinding(false)} /> : null}
    </>
  );
}

function statusLabel(status: ProjectLink["status"]): string {
  return { ok: "Online", offline: "Offline", missing: "Missing", unverified: "Unchecked" }[status];
}

function ActivityRow({ colors, entry }: { colors: Colors; entry: Activity }) {
  const { locale } = useI18n();
  const source = { panel: "by the user in the panel", bot: "by the bot", direct: "directly on the host" }[entry.source];
  const where = `${entry.projectName || "?"}@${entry.env || entry.hostLabel}`;
  return (
    <View style={{ paddingVertical: 10, paddingHorizontal: 16, gap: 2 }}>
      <Text style={{ fontSize: ui(13), color: colors.foreground }} numberOfLines={2}>{`${where} · ${entry.title}`}</Text>
      <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }} numberOfLines={2}>{[formatRelativeTime(entry.at, locale), translate(locale, source), entry.summary].filter(Boolean).join(" · ")}</Text>
    </View>
  );
}

function LinkSheet({ colors, link, active, onClose }: { colors: Colors; link: ProjectLink; active: boolean; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const update = useRpc(projectsUpdateRpc);
  const unlink = useRpc(projectsUnlinkRpc);
  const verify = useRpc(projectsVerifyRpc);
  const [initial] = useState(link);
  const [env, setEnv] = useState(link.env);
  const [purpose, setPurpose] = useState(link.purpose);
  const [notes, setNotes] = useState(link.notes);
  const [allow, setAllow] = useState(link.allow);
  const [maxAgents, setMaxAgents] = useState(String(link.maxConcurrentAgents));
  const [provider, setProvider] = useState(link.defaults.provider ?? "");
  const [model, setModel] = useState(link.defaults.model ?? "");
  const [defaultWorkspaceId, setDefaultWorkspaceId] = useState<string | null>(link.defaultWorkspaceId);
  const [wsNotes, setWsNotes] = useState<Record<string, string>>(() =>
    Object.fromEntries(link.workspaces.filter((workspace) => !workspace.archived).map((workspace) => [workspace.id, workspace.notes])),
  );
  const [busy, setBusy] = useState(false);
  const maxValue = /^\s*\d+\s*$/.test(maxAgents) ? Number.parseInt(maxAgents, 10) : Number.NaN;
  const maxValid = Number.isInteger(maxValue) && maxValue >= 1 && maxValue <= 8;
  const editedWsNotes: Record<string, string> = {};
  const expectedWsNotes: Record<string, string> = {};
  for (const workspace of initial.workspaces.filter((entry) => !entry.archived)) {
    const nextNote = (wsNotes[workspace.id] ?? workspace.notes).trim();
    if (nextNote !== workspace.notes) {
      editedWsNotes[workspace.id] = nextNote;
      expectedWsNotes[workspace.id] = workspace.notes;
    }
  }
  const patch = {
    ...(env.trim() !== initial.env ? { env: env.trim() } : {}),
    ...(purpose !== initial.purpose ? { purpose } : {}),
    ...(notes !== initial.notes ? { notes } : {}),
    ...(allow.length !== initial.allow.length || allow.some((action) => !initial.allow.includes(action)) ? { allow } : {}),
    ...(maxValid && maxValue !== initial.maxConcurrentAgents ? { maxConcurrentAgents: maxValue } : {}),
    ...((provider.trim() || null) !== initial.defaults.provider ? { provider: provider.trim() || null } : {}),
    ...((model.trim() || null) !== initial.defaults.model ? { model: model.trim() || null } : {}),
    ...(defaultWorkspaceId !== initial.defaultWorkspaceId ? { defaultWorkspaceId } : {}),
    ...(Object.keys(editedWsNotes).length ? { workspaceNotes: editedWsNotes } : {}),
  };
  const changed = Object.keys(patch) as (keyof typeof patch)[];
  // The server compares each edited field with these opening values and refuses the save if it changed meanwhile.
  const expected = Object.fromEntries(changed.map((key) => [
    key,
    key === "provider" || key === "model"
      ? initial.defaults[key]
      : key === "workspaceNotes"
        ? expectedWsNotes
        : initial[key],
  ]));
  const refresh = () => queryClient.invalidateQueries({ queryKey: listKey(link.botId) });

  const run = async (work: () => Promise<unknown>, close: boolean) => {
    setBusy(true);
    try {
      await work();
      await refresh();
      if (close) onClose();
    } catch (error) {
      toast.error(errorText(error));
      void refresh();
    } finally {
      setBusy(false);
    }
  };
  const toggle = (action: ProjectLink["allow"][number], on: boolean) => setAllow((current) => (on ? [...new Set([...current, action])] : current.filter((entry) => entry !== action)));
  const remove = async () => {
    if (!(await confirmDialog({ title: tr("Unlink project"), message: translate(locale, "Unlink {{name}}? Its notes are removed; the project itself stays on its host.", { name: linkLabel(link) }), confirmLabel: tr("Unlink"), destructive: true }))) return;
    await run(() => unlink({ id: link.id }), true);
  };
  const workspaces = link.workspaces.filter((workspace) => !workspace.archived);

  return (
    <Modal title={linkLabel(link)} open onOpenChange={(value) => !value && !busy && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{`${link.hostLabel || link.serverId} · ${link.rootPath ?? "?"}${link.statusReason ? ` · ${link.statusReason}` : ""}`}</Text>
        <SettingsCard>
          <InputField colors={colors} label={tr("Environment label")} hint={tr("dev, test, staging, prod...")} initialValue={env} onChangeText={setEnv} />
          <TextAreaField colors={colors} label={tr("Purpose")} value={purpose} onChangeText={setPurpose} minHeight={56} />
          <TextAreaField colors={colors} label={tr("Notes")} hint={tr("What the bot knows about this copy: how to build, test and deploy, caveats. The bot keeps these up to date too.")} value={notes} onChangeText={setNotes} minHeight={120} />
          <SettingsRow label={tr("Start agents")} hint={tr("The bot may start and steer agents here")}>
            <Switch colors={colors} label={tr("Start agents")} value={allow.includes("dispatch")} onValueChange={(on) => toggle("dispatch", on)} />
          </SettingsRow>
          <SettingsRow label={tr("Create workspaces")} hint={tr("The bot may open new workspaces and worktrees here")}>
            <Switch colors={colors} label={tr("Create workspaces")} value={allow.includes("manage")} onValueChange={(on) => toggle("manage", on)} />
          </SettingsRow>
        </SettingsCard>
        <SettingsCard>
          <InputField colors={colors} label={tr("Agents at once")} hint={tr("How many agents the bot may run here at the same time (1-8). The bot can lower it, not raise it.")} error={maxValid ? undefined : tr("Enter a whole number from 1 to 8")} initialValue={maxAgents} keyboardType="number-pad" onChangeText={setMaxAgents} />
          <InputField colors={colors} label={tr("Agent provider")} hint={tr("Provider for agents started here, such as claude or codex. Empty uses the bot's own when the host has it.")} initialValue={provider} autoCapitalize="none" autoCorrect={false} onChangeText={setProvider} />
          <InputField colors={colors} label={tr("Agent model")} hint={tr("Model for that provider. Empty uses its default.")} initialValue={model} autoCapitalize="none" autoCorrect={false} onChangeText={setModel} />
        </SettingsCard>
        <SettingsCard>
          {workspaces.length === 0 ? <CardNote colors={colors} text={tr("No workspaces seen yet")} /> : null}
          {workspaces.map((workspace) => {
            const isDefault = workspace.id === defaultWorkspaceId;
            return (
              <View key={workspace.id} style={{ paddingVertical: 8, gap: 4 }}>
                <SettingsRow
                  label={`${workspace.name}${isDefault ? ` (${translate(locale, "default")})` : ""}`}
                  hint={[workspace.branch, workspace.directory].filter(Boolean).join(" · ")}
                >
                  <Button
                    colors={colors}
                    variant="ghost"
                    label={isDefault ? tr("Clear default") : tr("Set default")}
                    disabled={busy}
                    onPress={() => setDefaultWorkspaceId(isDefault ? null : workspace.id)}
                  />
                </SettingsRow>
                <InputField
                  colors={colors}
                  label={translate(locale, "Workspace notes: {{name}}", { name: workspace.name })}
                  initialValue={wsNotes[workspace.id] ?? workspace.notes}
                  onChangeText={(value) => setWsNotes((current) => ({ ...current, [workspace.id]: value }))}
                />
              </View>
            );
          })}
        </SettingsCard>
        {active ? <Alert colors={colors} variant="warning" description={tr("Stop active agents or wait for them to finish before unlinking.")} /> : null}
        <SheetActions leading={<Button colors={colors} variant="ghost" icon="Trash2" label={tr("Unlink")} disabled={busy || active} onPress={() => void remove()} />}>
          <Button colors={colors} variant="ghost" icon="RefreshCw" label={tr("Check")} disabled={busy} onPress={() => void run(() => verify({ id: link.id }), false)} />
          <Button colors={colors} variant="default" label={busy ? tr("Saving...") : tr("Save")} disabled={busy || !changed.length || !maxValid} onPress={() => void run(() => update({ id: link.id, patch, expected }), true)} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

function FindSheet({ colors, botId, linked, onClose }: { colors: Colors; botId: string; linked: readonly ProjectLink[]; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const discover = useRpc(projectsDiscoverRpc);
  const link = useRpc(projectsLinkRpc);
  const [text, setText] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const result = useQuery({ queryKey: ["paseo-bots", "projects-discover", search], queryFn: () => discover(search ? { query: search } : {}) });
  const submit = () => {
    if (text.trim() === search) void result.refetch();
    else setSearch(text.trim());
  };
  const isLinked = (copy: ProjectCandidateRow) => linked.some((entry) => entry.serverId === copy.serverId && entry.projectId === copy.projectId);

  const add = async (copies: ProjectCandidateRow[]) => {
    setBusy(true);
    try {
      const saved = await link({ botId, refs: copies.map((copy) => ({ ref: copy.ref, ...(copy.envGuess ? { env: copy.envGuess } : {}) })) });
      await queryClient.invalidateQueries({ queryKey: listKey(botId) });
      if (saved.errors.length) toast.error(saved.errors.join("\n"));
      else toast.show(translate(locale, "Linked {{count}} project copies", { count: saved.linked.length }));
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  const hosts = result.data?.hosts ?? [];
  const groups = result.data?.groups ?? [];
  return (
    <Modal title={tr("Find projects")} open onOpenChange={(value) => !value && !busy && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{tr("Searches the projects on this host and every connected host. Copies with the same git remote or folder name are grouped.")}</Text>
        <SettingsCard>
          <InputField colors={colors} label={tr("Project name")} hint={tr("Words from its name, repo or folder; empty lists everything")} initialValue="" onChangeText={setText} onSubmitEditing={submit} />
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="default" icon="Search" label={result.isFetching ? tr("Searching...") : tr("Search")} disabled={result.isFetching} onPress={submit} />
        </SheetActions>
        {hosts.length ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{hosts.map((entry) => `${entry.hostLabel}: ${entry.status}${entry.error ? ` (${entry.error})` : ""}`).join(" · ")}</Text> : null}
        {result.error ? <Alert colors={colors} variant="error" description={errorText(result.error)} /> : null}
        {!result.error && groups.length === 0 && !result.isFetching ? <CardNote colors={colors} text={tr("No matching projects")} /> : null}
        {groups.map((group) => {
          const open = group.copies.filter((copy) => !isLinked(copy));
          return (
            <SettingsCard key={group.key}>
              <SettingsAction label={group.name} hint={translate(locale, "{{count}} copies", { count: group.copies.length })} actionLabel={tr("Link all")} disabled={busy || open.length === 0} onPress={() => void add(open)} />
              {group.copies.map((copy) => (
                <SettingsRow key={copy.ref} label={`${copy.hostLabel}${copy.envGuess ? ` · ${copy.envGuess}` : ""}`} hint={[copy.rootPath, copy.linkedBy.length ? translate(locale, "linked to {{names}}", { names: copy.linkedBy.join(", ") }) : null].filter(Boolean).join(" · ")}>
                  {isLinked(copy) ? <StatusBadge colors={colors} label={tr("Linked")} variant="success" /> : <Button colors={colors} label={tr("Link")} disabled={busy} onPress={() => void add([copy])} />}
                </SettingsRow>
              ))}
            </SettingsCard>
          );
        })}
      </Modal.Content>
    </Modal>
  );
}
