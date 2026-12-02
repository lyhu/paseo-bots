import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { Bot, LibraryMcpServer } from "../../shared/bot";
import { mcpServerTested, mcpTarget } from "../../shared/library";
import { mcpProbeRpc } from "../../shared/rpc";
import { formatRelativeTime } from "../i18n/format";
import { translate, useI18n, useT } from "../i18n";
import { errorText, MONO_FONT, MONO_PROPS } from "../native";
import { Alert, Button, CardNote, SectionLink, SectionMeta } from "../panel/controls";
import { code, ui } from "../typography";
import { ServerSheet, type McpDraft } from "./McpSheets";
import { McpOAuth } from "./McpOAuth";
import { BotsCard, DangerZone, PageTitle } from "./parts";

type Colors = PluginTheme["colors"];

interface McpPageProps {
  colors: Colors;
  server: LibraryMcpServer;
  bots: Bot[];
  otherNames: string[];
  showTitle: boolean;
  onPatch(patch: Partial<LibraryMcpServer>): void;
  onToggleBot(bot: Bot, on: boolean): void;
  onDelete(): void;
}

/** Keys only: values are usually secrets. */
function keysHint(server: LibraryMcpServer, locale: string): string | null {
  const { config } = server;
  const keys = Object.keys(config.type === "stdio" ? config.env : config.headers);
  return keys.length ? `${translate(locale, config.type === "stdio" ? "Environment" : "Headers")}: ${keys.join(", ")}` : null;
}

export function McpPage({ colors, server, bots, otherNames, showTitle, onPatch, onToggleBot, onDelete }: McpPageProps) {
  const tr = useT();
  const { locale } = useI18n();
  const probe = useRpc(mcpProbeRpc);
  const [editing, setEditing] = useState(false);
  const [testing, setTesting] = useState(false);
  const testRequest = useRef(0);
  const testRunning = useRef(false);
  const latest = useRef(server);
  latest.current = server;
  const configKey = JSON.stringify(server.config);
  useEffect(() => {
    testRunning.current = false;
    setTesting(false);
    return () => { testRequest.current++; };
  }, [probe]);

  /** Tests the connection; `enable` turns the server on when it connects. */
  const test = async (enable = false) => {
    if (testRunning.current) return;
    const snapshot = latest.current;
    const config = JSON.stringify(snapshot.config);
    const request = ++testRequest.current;
    testRunning.current = true;
    setTesting(true);
    try {
      // OAuth credentials are looked up against the saved server, never an unsaved draft.
      const result = await probe({ config: snapshot.config, serverId: snapshot.id });
      if (request !== testRequest.current || latest.current.id !== snapshot.id || JSON.stringify(latest.current.config) !== config) return;
      const checkedAt = new Date().toISOString();
      onPatch(result.ok ? { tools: result.tools, checkError: null, checkedAt, ...(enable ? { enabled: true } : {}) } : { checkError: result.error, checkedAt });
    } catch (error) {
      if (request === testRequest.current && latest.current.id === snapshot.id && JSON.stringify(latest.current.config) === config) onPatch({ checkError: errorText(error), checkedAt: new Date().toISOString() });
    } finally {
      if (request === testRequest.current) { testRunning.current = false; setTesting(false); }
    }
  };
  const tested = mcpServerTested(server);

  const tools = server.tools ?? [];
  const toolsMeta = testing
    ? tr("Connecting...")
    : server.checkedAt
      ? `${server.tools ? tr("{{count}} tools · ", { count: tools.length }) : ""}${translate(locale, "checked {{time}}", { time: formatRelativeTime(server.checkedAt, locale) })}`
      : "";

  return (
    <>
      {showTitle ? <PageTitle colors={colors} title={server.name} /> : null}
      {!server.enabled && !tested ? (
        <View style={{ marginBottom: 24, gap: 12 }}>
          <Alert colors={colors} variant="warning" title={tr("Test before bots use it")} description={tr("New servers arrive switched off. The test starts it on this host and lists its tools; it turns on once it connects.")} />
          <View style={{ alignItems: "flex-start" }}>
            <Button colors={colors} variant="outline" icon="PlugZap" label={testing ? tr("Testing...") : tr("Test and turn on")} disabled={testing} onPress={() => void test(true)} />
          </View>
        </View>
      ) : null}
      <SettingsSection title={tr("Server")}>
        <SettingsCard>
          <SettingsSwitch
            label={tr("Enabled")}
            hint={tested ? tr("When off, no bot gets this server") : tr("Test it to turn it on")}
            value={server.enabled}
            disabled={testing}
            onValueChange={(enabled) => (enabled && !tested ? void test(true) : onPatch({ enabled }))}
          />
          <SettingsAction label={tr("Connection")} hint={[mcpTarget(server.config), keysHint(server, locale)].filter(Boolean).join("\n")} actionLabel={tr("Edit")} onPress={() => setEditing(true)} />
        </SettingsCard>
      </SettingsSection>

      {server.config.type !== "stdio" && server.config.oauth ? <McpOAuth
        key={`${server.id}:${configKey}`}
        serverId={server.id}
        onConnected={(newConnection) => void test(newConnection)}
        onDisconnected={() => {
          testRequest.current++;
          testRunning.current = false;
          setTesting(false);
          onPatch({ enabled: false, tools: null, checkedAt: null, checkError: null });
        }}
      /> : null}

      <SettingsSection
        title={tr("Tools")}
        info={tr('Connects the way an agent would and lists what the server offers. Use these names for "Always allowed" in a bot\'s Access settings.')}
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            {toolsMeta ? <SectionMeta colors={colors} text={toolsMeta} /> : null}
            {testing ? null : <SectionLink colors={colors} icon="RefreshCw" label={server.checkedAt ? tr("Test again") : tr("Test connection")} onPress={() => void test()} />}
          </View>
        }
      >
        <SettingsCard>
          {testing ? <CardNote colors={colors} loading text={tr("Starting the server and listing its tools...")} /> : null}
          {!testing && server.checkError ? <SettingsRow label={tr("Couldn't connect")} error={server.checkError} /> : null}
          {!testing && !server.checkError && server.tools === null ? <CardNote colors={colors} text={tr("Test the connection to see this server's tools")} /> : null}
          {!testing && !server.checkError && server.tools?.length === 0 ? <CardNote colors={colors} text={tr("The server lists no tools")} /> : null}
          {!testing && !server.checkError
            ? tools.map((tool) => (
                <View key={tool.name} style={{ paddingVertical: 12, paddingHorizontal: 16, gap: 4 }}>
                  <Text selectable numberOfLines={1} {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), color: colors.foreground }}>
                    {server.name}/{tool.name}
                  </Text>
                  {tool.description ? (
                    <Text numberOfLines={2} style={{ fontSize: ui(12), color: colors.foregroundMuted }}>
                      {tool.description}
                    </Text>
                  ) : null}
                </View>
              ))
            : null}
        </SettingsCard>
      </SettingsSection>

      <BotsCard colors={colors} bots={bots} noun="server" uses={(bot) => bot.mcpServerIds.includes(server.id)} onToggle={onToggleBot} />

      <DangerZone
        label={tr("Delete server")}
        hint={tr("Removes it from the library and from every bot")}
        actionLabel={tr("Delete")}
        confirmTitle={tr("Delete MCP server?")}
        confirmMessage={translate(locale, 'Delete "{{name}}"? No bot will get it any more.', { name: server.name })}
        onConfirm={onDelete}
      />

      {editing ? (
        <ServerSheet
          colors={colors}
          initial={server}
          isNew={false}
          otherNames={otherNames}
          onClose={() => setEditing(false)}
          onSave={(draft: McpDraft) => {
            setEditing(false);
            const changed = JSON.stringify(draft.config) !== JSON.stringify(server.config);
            // Wait for the saved settings to reach this page before testing or signing in.
            // An old in-flight test cannot enable or populate a newly edited connection.
            if (changed) { testRequest.current++; testRunning.current = false; setTesting(false); }
            onPatch({ ...draft, ...(changed ? { enabled: false, tools: null, checkError: null, checkedAt: null } : {}) });
          }}
        />
      ) : null}
    </>
  );
}
