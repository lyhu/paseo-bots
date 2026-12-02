import { useHosts, useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSelect, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { APPS_MCP_NAME } from "../../shared/apps";
import { botMcpServers, toolGrants } from "../../shared/bot";
import { TOOLS_MCP_NAME } from "../../shared/bot-tools";
import { commandListRpc, commandRemoveRpc } from "../../shared/rpc";
import { useAgentProfiles, useBotHost, useHostWorkspaces, usePaseoTools, useProviders } from "../data";
import { errorText } from "../native";
import type { PanelProps } from "./BotPanel";
import { AdvancedToggle, CardNote, DrillRow, InputField, SectionMeta, StatusBadge, TextAreaField } from "./controls";
import { AppsPicker } from "./AppsPicker";
import { LibraryPicker } from "./LibraryPicker";
import { translate, useI18n, useT } from "../i18n";

const MANAGED = "__managed__";
/** Shown by a select whose value isn't one of its options (SettingsSelect displays the raw value). */
const CUSTOM = "Custom";
const ABSOLUTE_PATH = /^(\/|~(\/|$)|[A-Za-z]:[\\/]|\\\\)/;

// ---------------------------------------------------------------- access

export function AccessSection(props: PanelProps) {
  const tr = useT();
  const { colors, bot, localHost, onPatch } = props;
  // A folder or grants already set count as in use, so they show.
  const [advanced, setAdvanced] = useState(bot.cwd !== null || bot.alwaysAllow.length > 0);
  return (
    <>
      <PaseoToolsSection colors={colors} bot={bot} localHost={localHost} />
      <LibraryPicker {...props} kind="mcp" title={tr("MCP servers")} info={tr("Added on top of the MCP servers the provider already loads. Paseo's own tools are always included. Add and edit servers in Skills & Tools.")} />
      <AppsPicker colors={colors} bot={bot} localHost={localHost} onPatch={onPatch} />
      <AdvancedToggle colors={colors} open={advanced} onToggle={() => setAdvanced(!advanced)} />
      {advanced ? (
        <>
          <FolderSection {...props} />
          <GrantsSection {...props} />
        </>
      ) : null}
    </>
  );
}

function FolderSection({ colors, bot, localHost, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const workspaces = useHostWorkspaces(host);
  const [pathText, setPathText] = useState(bot.cwd ?? "");
  // Picking a folder from the list rewrites the path field; remounting resets its text.
  const [pathKey, setPathKey] = useState(0);
  const options = [
    ...(host.isLocal ? [{ label: tr("Shared"), value: MANAGED }] : []),
    ...(workspaces.data ?? []).map((workspace) => ({ label: workspace.label, value: workspace.directory })),
  ];
  const folderValue = bot.cwd === null ? (host.isLocal ? MANAGED : translate(locale, "Choose a folder")) : options.some((option) => option.value === bot.cwd) ? bot.cwd : CUSTOM;
  const pathError = pathText.trim() && !ABSOLUTE_PATH.test(pathText.trim()) ? tr("Use an absolute path") : null;
  return (
    <SettingsSection title={tr("Working folder")} info={tr("Where the bot's chats run. The shared folder keeps every bot chat in one Bots workspace.")}>
      <SettingsCard>
        <SettingsSelect
          label={tr("Folder")}
          value={folderValue}
          options={options}
          onValueChange={(next) => {
            const cwd = next === MANAGED ? null : next;
            onPatch({ cwd });
            setPathText(cwd ?? "");
            setPathKey((key) => key + 1);
          }}
        />
        <InputField
          colors={colors}
          key={pathKey}
          label={tr("Path")}
          hint={host.isLocal ? tr("Empty uses the shared Bots folder") : tr("A folder on the bot's host")}
          error={pathError}
          initialValue={pathText}
          placeholder={host.isLocal ? tr("Shared Bots folder") : "/Users/me/work"}
          onChangeText={(text) => {
            setPathText(text);
            const trimmed = text.trim();
            if (!trimmed) onPatch({ cwd: null });
            else if (ABSOLUTE_PATH.test(trimmed)) onPatch({ cwd: trimmed });
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function GrantsSection({ colors, bot, library, localHost, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const [allowText, setAllowText] = useState(bot.alwaysAllow.join("\n"));
  const lines = allowText.split("\n").map((line) => line.trim()).filter(Boolean);
  const servers = botMcpServers(bot, library);
  const oauthNeedsProviderApproval = bot.provider !== "claude" && servers.some((server) => server.config.type !== "stdio" && server.config.oauth);
  // Only grants for the bot's own servers are sent; Paseo rejects the rest.
  const active = new Set([...servers.map((server) => server.name), ...(host.isLocal && bot.apps.length ? [APPS_MCP_NAME] : []), ...(host.isLocal ? [TOOLS_MCP_NAME] : [])]);
  const grants = toolGrants(lines).filter((grant) => active.has(grant.server));
  const ignored = lines.length - grants.length;
  return (
    <SettingsSection
      title={tr("Always allowed")}
      info={tr('Tools from the bot\'s MCP servers it may use without asking, one "server/tool" per line. Only providers with exact tool grants (Claude, Codex, OpenCode) accept these.')}
      trailing={<SectionMeta colors={colors} text={`${translate(locale, "{{count}} valid", { count: grants.length })}${ignored ? ` · ${translate(locale, "{{count}} ignored", { count: ignored })}` : ""}`} tone={ignored ? "warning" : undefined} />}
    >
      <SettingsCard>
        {oauthNeedsProviderApproval ? <SettingsRow label={tr("OAuth approvals")} hint={tr("With this Paseo version, automatic approval of individual OAuth tools is available only with Claude. Other providers use their normal approval prompts.")} /> : null}
        <TextAreaField
          colors={colors}
          monospace
          accessibilityLabel={tr("Always allowed tools")}
          value={allowText}
          onChangeText={(text) => {
            setAllowText(text);
            onPatch({ alwaysAllow: text.split("\n").map((line) => line.trim()).filter(Boolean) });
          }}
          autoCapitalize="none"
          autoCorrect={false}
          minHeight={72}
          placeholder={"gmail/search_threads\nfetch/fetch"}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

/**
 * Paseo adds its own tools (other agents, workspaces, terminals, schedules, the
 * browser) to every agent it starts, bots included. Whether it does is a host
 * setting, so this shows it and can turn it back on.
 */
function PaseoToolsSection({ colors, bot, localHost }: Pick<PanelProps, "colors" | "bot" | "localHost">) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const tools = usePaseoTools(host, bot.provider);
  const [busy, setBusy] = useState(false);
  const state = tools.state;
  const label = !state ? (tools.loading ? tr("Checking...") : tr("Couldn't read the host's settings")) : state.on ? tr("Included in every chat") : tr("Turned off");
  const hint = !state
    ? null
    : state.on
      ? tr("Other agents, workspaces, terminals, schedules and the browser")
      : state.reason === "provider"
        ? translate(locale, "Off for {{provider}} on {{host}}", { provider: bot.provider, host: host.label })
        : state.reason === "host"
          ? translate(locale, "Off for every agent on {{host}}", { host: host.label })
          : translate(locale, "Paseo's MCP server is off on {{host}}", { host: host.label });
  return (
    <SettingsSection title={tr("Paseo tools")} info={tr("Paseo gives every agent it starts its own tools, bots included. Changing this changes it for all agents on the host.")}>
      <SettingsCard>
        {state && !state.on && state.reason !== "mcp" ? (
          <SettingsAction
            label={label}
            hint={hint ?? undefined}
            actionLabel={busy ? tr("Turning on...") : tr("Turn on")}
            disabled={busy}
            onPress={() => {
              setBusy(true);
              void tools.turnOn().finally(() => setBusy(false));
            }}
          />
        ) : (
          <SettingsRow label={label} hint={hint ?? undefined}>
            {state?.on ? <StatusBadge colors={colors} label={tr("On")} variant="success" /> : null}
          </SettingsRow>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

// ---------------------------------------------------------------- model

export function ModelSection({ colors, bot, localHost, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const hosts = useHosts();
  const providers = useProviders(host);
  const profiles = useAgentProfiles(host);
  const provider = providers.data?.find((entry) => entry.provider === bot.provider);
  const models = (provider?.models ?? []).filter((model) => model.isSelectable !== false);
  const model = models.find((entry) => entry.id === bot.model);
  const thinking = model?.thinkingOptions ?? models.find((entry) => entry.isDefault)?.thinkingOptions ?? [];
  const profile = (profiles.data ?? []).find((entry) => entry.provider === bot.provider && (entry.model ?? null) === bot.model);
  const providerPlaceholder = providers.isLoading ? tr("Loading...") : tr("Choose a provider");
  // Another host counts as in use, so it shows.
  const [advanced, setAdvanced] = useState(bot.hostId !== null);

  return (
    <>
      <SettingsSection title={tr("Agent")} info={tr("The provider and model each new chat and routine run starts with.")}>
        <SettingsCard>
          <SettingsSelect
            label={tr("Provider")}
            value={bot.provider || providerPlaceholder}
            disabled={providers.isLoading}
            options={(providers.data ?? []).map((entry) => ({ label: (entry.label ?? entry.provider) + (entry.status === "ready" ? "" : ` (${entry.status})`), value: entry.provider }))}
            onValueChange={(value) => {
              const entry = providers.data?.find((candidate) => candidate.provider === value);
              onPatch({ provider: value, model: null, modeId: entry?.defaultModeId ?? null, thinkingOptionId: null });
            }}
          />
          <SettingsSelect
            label={tr("Model")}
            value={provider ? (bot.model ?? "") : translate(locale, "Choose a provider first")}
            disabled={!provider}
            options={provider ? [{ label: tr("Default"), value: "" }, ...models.map((entry) => ({ label: entry.label, value: entry.id }))] : []}
            onValueChange={(value) => onPatch({ model: value || null, thinkingOptionId: null })}
          />
          {thinking.length > 0 ? (
            <SettingsSelect
              label={tr("Thinking")}
              value={bot.thinkingOptionId ?? ""}
              options={[{ label: tr("Default"), value: "" }, ...thinking.map((option) => ({ label: option.label, value: option.id }))]}
              onValueChange={(value) => onPatch({ thinkingOptionId: value || null })}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
  
      <AdvancedToggle colors={colors} open={advanced} onToggle={() => setAdvanced(!advanced)} />
      {advanced ? (
        <SettingsSection title={tr("Where it runs")} info={tr("The Paseo host the bot's chats start on, and an agent profile that fills in the settings above.")}>
          <SettingsCard>
            <SettingsSelect
              label={tr("Host")}
              hint={host.isLocal ? tr("This host") : undefined}
              error={host.online ? null : translate(locale, "{{host}} is offline, so its providers can't be listed", { host: host.label })}
              value={bot.hostId ?? ""}
              options={[
                { label: localHost.label, value: "" },
                ...hosts
                  .filter((entry) => entry.serverId !== localHost.id)
                  .map((entry) => ({ label: `${entry.label}${entry.status === "online" ? "" : ` (${entry.status})`}`, value: entry.serverId })),
              ]}
              onValueChange={(value) => onPatch({ hostId: value || null, provider: "", model: null, modeId: null, thinkingOptionId: null, cwd: value ? bot.cwd : null })}
            />
            {(profiles.data ?? []).length > 0 ? (
              <SettingsSelect
                label={tr("Agent profile")}
                hint={tr("Fills in provider, model, mode and thinking")}
                value={profile?.id ?? CUSTOM}
                options={profiles.data!.map((entry) => ({ label: entry.name, value: entry.id }))}
                onValueChange={(id) => {
                  const chosen = profiles.data?.find((entry) => entry.id === id);
                  if (chosen) onPatch({ provider: chosen.provider, model: chosen.model ?? null, modeId: chosen.modeId ?? null, thinkingOptionId: chosen.thinkingOptionId ?? null });
                }}
              />
            ) : null}
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------- permissions

export function PermissionsSection({ colors, bot, localHost, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const host = useBotHost(bot.hostId, localHost);
  const providers = useProviders(host);
  const provider = providers.data?.find((entry) => entry.provider === bot.provider);
  const modes = provider?.modes ?? [];
  const current = modes.find((mode) => mode.id === (bot.modeId ?? provider?.defaultModeId));
  return (
    <>
      <SettingsSection title={tr("Approval")} info={tr("How much the bot may do before asking you. Also applies to its routines.")}>
        <SettingsCard>
          <SettingsSelect
            label={tr("Mode")}
            hint={provider ? (current?.description ? `${current.label}: ${current.description}` : undefined) : tr("Pick a provider under Model to see its modes")}
            value={provider ? (bot.modeId ?? "") : translate(locale, "Choose a provider first")}
            disabled={!provider}
            options={provider ? [{ label: tr("Default"), value: "" }, ...modes.map((mode) => ({ label: mode.label, value: mode.id }))] : []}
            onValueChange={(value) => onPatch({ modeId: value || null })}
          />
        </SettingsCard>
      </SettingsSection>
      {host.isLocal ? (
        <SettingsSection title={tr("Other bots")} info={tr("Whether this bot may ask other bots on this host for help. Each request starts a chat under the other bot, which works with its own settings.")}>
          <SettingsCard>
            <SettingsSelect
              label={tr("Contact other bots")}
              hint={bot.contactBots === "ask" ? tr("You approve each request, when the mode asks before using tools") : bot.contactBots === "allow" ? tr("Without asking you first") : tr("Never")}
              value={bot.contactBots}
              options={[
                { label: tr("Ask first"), value: "ask" },
                { label: tr("Allowed"), value: "allow" },
                { label: tr("Off"), value: "off" },
              ]}
              onValueChange={(contactBots) => onPatch({ contactBots })}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}
      {host.isLocal ? <AllowedCommands colors={colors} bot={bot} /> : null}
    </>
  );
}

/** OpenMausBot's saved commands: each is one exact command in one folder, added from its approval card. */
function AllowedCommands({ colors, bot }: Pick<PanelProps, "colors" | "bot">) {
  const tr = useT();
  const { locale } = useI18n();
  const list = useRpc(commandListRpc);
  const remove = useRpc(commandRemoveRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const key = ["paseo-bots", "commands", bot.id];
  const rules = useQuery({ queryKey: key, queryFn: () => list({ botId: bot.id }) });
  const items = rules.data?.rules ?? [];
  const info = tr("Commands this bot runs without asking you: the exact command, in the exact folder. Add one with Always allow on the command's approval card.");
  return (
    <SettingsSection title={tr("Commands")} info={info}>
      <SettingsCard>
        <DrillRow colors={colors} label={tr("Allowed commands")} hint={rules.isLoading ? tr("Loading...") : items.length ? translate(locale, items.length === 1 ? "{{count}} command" : "{{count}} commands", { count: items.length }) : tr("None yet")} onPress={() => setOpen(true)} />
      </SettingsCard>
      {open ? (
        <Modal title={tr("Allowed commands")} open onOpenChange={(next) => !next && setOpen(false)}>
          <Modal.Content>
            <SettingsCard>
              {items.length === 0 ? <CardNote colors={colors} text={tr("None yet. Add one with Always allow on a command's approval card.")} /> : null}
              {items.map((rule) => (
                <SettingsAction
                  key={rule.id}
                  label={rule.command}
                  hint={rule.cwd}
                  actionLabel={tr("Remove")}
                  onPress={() =>
                    void remove({ botId: bot.id, id: rule.id })
                      .then(() => queryClient.invalidateQueries({ queryKey: key }))
                      .catch((error: unknown) => toast.error(errorText(error)))
                  }
                />
              ))}
            </SettingsCard>
          </Modal.Content>
        </Modal>
      ) : null}
    </SettingsSection>
  );
}
