import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Modal, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import type { Bot, BotGroup } from "../../shared/bot";
import { addImportedBots } from "../../shared/library";
import { exportTeamRpc, importTeamRpc } from "../../shared/rpc";
import { translate, useI18n, useT } from "../i18n";
import { errorText } from "../native";
import { Button, CardNote, FormTextArea, SheetActions } from "../panel/controls";
import { useBotSettings } from "../useBotSettings";

type Colors = PluginTheme["colors"];

export function TeamFileDialog({ colors, onClose }: { colors: Colors; onClose(): void }) {
  const { settings, commit } = useBotSettings();
  const tr = useT();
  return <Modal title={tr("Team file")} open onOpenChange={(open) => !open && onClose()}>
    <Modal.Content>
      {settings.status === "ready" ? <TeamFileForm colors={colors} bots={settings.values.bots.filter((bot) => !bot.archived)} groups={settings.values.groups ?? []} commit={commit} /> : <CardNote colors={colors} text={settings.status === "loading" ? tr("Loading bots…") : tr("Bot settings can't be read.")} loading={settings.status === "loading"} />}
    </Modal.Content>
  </Modal>;
}

/** A team file: every bot that isn't archived and the teams they're on, in one file; and adding those of one. */
function TeamFileForm({ colors, bots, groups, commit }: { colors: Colors; bots: Bot[]; groups: BotGroup[]; commit: ReturnType<typeof useBotSettings>["commit"] }) {
  const exportTeam = useRpc(exportTeamRpc);
  const importTeam = useRpc(importTeamRpc);
  const toast = useToast();
  const tr = useT();
  const { locale } = useI18n();
  const [includeMemory, setIncludeMemory] = useState(false);
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState<"export" | "import" | null>(null);

  const copyTeam = async () => {
    setBusy("export");
    try {
      const file = await exportTeam({ bots, groups, includeMemory });
      await copyText(file.json);
      toast.show(bots.length === 1 ? tr("Team file with {{count}} bot copied", { count: bots.length }) : tr("Team file with {{count}} bots copied", { count: bots.length }), { variant: "success" });
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const addTeam = async () => {
    setBusy("import");
    try {
      const imported = await importTeam({ json });
      if (await commit((current) => addImportedBots(current, imported.bots, imported.teams))) {
        setJson("");
        const added = imported.bots.length === 1 ? tr("Added {{count}} bot", { count: imported.bots.length }) : tr("Added {{count}} bots", { count: imported.bots.length });
        const teams = imported.teams.length === 1 ? tr(" and {{count}} team", { count: imported.teams.length }) : imported.teams.length ? tr(" and {{count}} teams", { count: imported.teams.length }) : "";
        toast.show(tr("{{added}}. Routines arrive paused and skills need a review.", { added: `${added}${teams}` }), { variant: "success" });
      }
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <SettingsSection title={tr("Team file")} info={tr("Share your bots and their teams at once. Chats, keys and each bot's host, folder, tool grants and connected apps stay behind. Imports only add bots and teams; a bot name already in use gets a number.")}>
      <SettingsCard>
        <SettingsSwitch label={tr("Include memory")} hint={tr("MEMORY.md and topic files. Leave off when sharing with someone else.")} value={includeMemory} onValueChange={setIncludeMemory} />
        <SettingsAction
          label={tr("Copy a team file")}
          hint={bots.length ? tr("{{bots}}{{teams}}, all but archived ones", { bots: `${bots.length} ${translate(locale, bots.length === 1 ? "bot" : "bots")}`, teams: groups.length ? tr(" on {{count}} {{teams}}", { count: groups.length, teams: translate(locale, groups.length === 1 ? "team" : "teams") }) : "" }) : tr("No bots to share yet")}
          actionLabel={busy === "export" ? tr("Copying...") : tr("Copy")}
          disabled={!bots.length || busy !== null}
          onPress={() => void copyTeam()}
        />
      </SettingsCard>
      <FormTextArea colors={colors} monospace accessibilityLabel={tr("Team file to import")} value={json} onChangeText={setJson} autoCapitalize="none" autoCorrect={false} minHeight={120} placeholder='{"format": "paseo-bots-team", …}' />
      <SheetActions>
        <Button colors={colors} variant="default" label={busy === "import" ? tr("Adding...") : tr("Add bots")} loading={busy === "import"} disabled={!json.trim() || busy !== null} onPress={() => void addTeam()} />
      </SheetActions>
    </SettingsSection>
  );
}
