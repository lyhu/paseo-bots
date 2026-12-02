import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { randomSeed } from "../../shared/avatar";
import { avatarStyle, AVATAR_STYLE_OPTIONS } from "../../shared/avatar-options";
import type { Bot, BotAvatar, BotVoice } from "../../shared/bot";
import { Avatar } from "../Avatar";
import type { PanelProps } from "./BotPanel";
import { errorText, nativeTokens } from "../native";
import { canSpeak, speak, useVoices } from "../speech";
import { canPickFiles } from "../web";
import { Button, DrillRow, InputField, SheetActions, TextAreaField } from "./controls";
import { ColourRow, pickPicture, PictureSource } from "./picture";
import { translate, useI18n, useT } from "../i18n";

const DESCRIPTION_MAX = 4000;

export function IdentitySection({ colors, bot, onPatch }: PanelProps) {
  const tr = useT();
  const { locale } = useI18n();
  const avatar = useRef(bot.avatar);
  avatar.current = bot.avatar;
  const setAvatar = (patch: Partial<BotAvatar>) => {
    avatar.current = { ...avatar.current, ...patch };
    onPatch({ avatar: avatar.current });
  };
  const [sheet, setSheet] = useState(false);
  const [nameEmpty, setNameEmpty] = useState(!bot.name.trim());
  const length = bot.description.length;

  return (
    <>
      <SettingsSection title={tr("Avatar")}>
        <SettingsCard>
          <DrillRow colors={colors} label={tr("Picture")} hint={pictureHint(bot, locale)} hintLines={2} trailing={<Avatar avatar={bot.avatar} size={40} />} onPress={() => setSheet(true)} />
        </SettingsCard>
      </SettingsSection>
      {sheet ? <AvatarEditor colors={colors} bot={bot} setAvatar={setAvatar} onClose={() => setSheet(false)} /> : null}
      <SettingsSection title={tr("Profile")}>
        <SettingsCard>
          <InputField colors={colors}
            label={tr("Name")}
            error={nameEmpty ? tr("Give the bot a name") : null}
            initialValue={bot.name}
            placeholder={tr("Email Manager")}
            onChangeText={(name) => {
              setNameEmpty(!name.trim());
              onPatch({ name: name.replace(/\n/g, " ").slice(0, 100) });
            }}
          />
          <InputField colors={colors}
            label={tr("Title")}
            hint={tr("One line: what the bot does")}
            initialValue={bot.title}
            placeholder={tr("Describe what your bot does")}
            onChangeText={(title) => onPatch({ title: title.replace(/\n/g, " ").slice(0, 200) })}
          />
          <TextAreaField
            colors={colors}
            label={tr("Blurb")}
            hint={tr("Who the bot is. Shown in the bot list and given to the agent.")}
            error={length >= DESCRIPTION_MAX ? translate(locale, "At the {{max}} character limit", { max: DESCRIPTION_MAX }) : null}
            defaultValue={bot.description}
            maxLength={DESCRIPTION_MAX}
            onChangeText={(description) => onPatch({ description: description.slice(0, DESCRIPTION_MAX) })}
            placeholder={tr("Triages my inbox every morning and drafts replies in my voice.")}
          />
        </SettingsCard>
      </SettingsSection>
      {canSpeak ? <VoiceSection bot={bot} onPatch={onPatch} /> : null}
    </>
  );
}

function pictureHint(bot: Bot, locale: string): string {
  if (bot.avatar.imageUrl?.startsWith("data:")) return translate(locale, "Your picture");
  return bot.avatar.imageUrl ? translate(locale, "The image from its URL") : translate(locale, AVATAR_STYLE_OPTIONS.find((entry) => entry.value === avatarStyle(bot.avatar.style))!.description);
}

/** Everything about the picture: the face, its colour and shape, or a picture of your own. */
function AvatarEditor({ colors, bot, setAvatar, onClose }: { colors: PanelProps["colors"]; bot: Bot; setAvatar(patch: Partial<BotAvatar>): void; onClose(): void }) {
  const tr = useT();
  const { locale } = useI18n();
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const uploadLock = useRef(false), mounted = useRef(true);
  const latestSetAvatar = useRef(setAvatar);
  latestSetAvatar.current = setAvatar;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const upload = async () => {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setUploading(true);
    try { const imageUrl = await pickPicture(locale); if (imageUrl && mounted.current) latestSetAvatar.current({ imageUrl }); }
    catch (error) { if (mounted.current) toast.error(errorText(error)); }
    finally { uploadLock.current = false; if (mounted.current) setUploading(false); }
  };
  return (
    <Modal title={tr("Avatar")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <SettingsRow label={tr("Picture")} hint={pictureHint(bot, locale)}>
            <Avatar avatar={bot.avatar} size={56} dark={nativeTokens(colors).dark} />
          </SettingsRow>
          <SettingsSelect
            label={tr("Style")}
            value={bot.avatar.imageUrl ? "custom" : avatarStyle(bot.avatar.style)}
            options={[...AVATAR_STYLE_OPTIONS.map(({ label, value }) => ({ label: translate(locale, label), value })), ...(bot.avatar.imageUrl ? [{ label: tr("Custom picture"), value: "custom" }] : [])]}
            onValueChange={(style) => { if (style !== "custom") setAvatar({ style: avatarStyle(style), imageUrl: null }); }}
          />
          <SettingsAction label={tr("New face")} hint={tr("Draws a different one")} actionLabel={tr("Reroll")} onPress={() => setAvatar({ seed: randomSeed(), imageUrl: null })} />
          {canPickFiles ? <SettingsAction label={tr("Upload a picture")} hint={tr("Cropped to a square")} actionLabel={uploading ? tr("Loading…") : tr("Upload")} disabled={uploading} onPress={() => void upload()} /> : null}
          {!bot.avatar.imageUrl ? <>
            <ColourRow colors={colors} value={bot.avatar.palette} onChange={(palette) => setAvatar({ palette })} />
            <AvatarSeed seed={bot.avatar.seed} onChange={(seed) => setAvatar({ seed })} />
          </> : null}
          <SettingsSelect
            label={tr("Shape")}
            value={bot.avatar.shape}
            options={[
              { label: tr("Circle"), value: "circle" },
              { label: tr("Rounded"), value: "rounded" },
              { label: tr("Square"), value: "square" },
            ]}
            onValueChange={(shape) => setAvatar({ shape })}
          />
          <PictureSource colors={colors} imageUrl={bot.avatar.imageUrl} hint={tr("Optional. Replaces the built-in avatar")} placeholder="https://example.com/avatar.png" onChange={(imageUrl) => setAvatar({ imageUrl })} />
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="default" label={tr("Done")} onPress={onClose} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

function AvatarSeed({ seed, onChange }: { seed: string; onChange(seed: string): void }) {
  const tr = useT();
  const input = useRef<SettingsInputHandle>(null);
  useEffect(() => { if (input.current?.getText() !== seed) input.current?.replaceText(seed); }, [seed]);
  return <SettingsInput ref={input} label={tr("Seed")} hint={tr("The same seed and style always draw the same avatar")} initialValue={seed} onChangeText={(text) => {
    const next = text.slice(0, 200);
    if (next !== text) input.current?.replaceText(next);
    onChange(next);
  }} />;
}

/** The device voice a bot's replies are read in, and whether finished replies are read out. */
function VoiceSection({ bot, onPatch }: Pick<PanelProps, "bot" | "onPatch">) {
  const tr = useT();
  const { locale } = useI18n();
  const voices = useVoices();
  const setVoice = (patch: Partial<BotVoice>) => onPatch({ voice: { ...bot.voice, ...patch } });
  const missing = bot.voice.name !== null && voices.length > 0 && !voices.some((voice) => voice.name === bot.voice.name);
  return (
    <SettingsSection title={tr("Voice")} info={tr("Replies are read with this computer's voices. Voices differ between devices; a missing one reads with the default.")}>
      <SettingsCard>
        <SettingsSelect
          label={tr("Voice")}
          hint={missing ? translate(locale, "{{name}} isn't on this device", { name: bot.voice.name! }) : undefined}
          value={bot.voice.name ?? ""}
          options={[{ label: tr("Default"), value: "" }, ...voices.map((voice) => ({ label: voice.name.includes("(") ? voice.name : `${voice.name} (${voice.lang})`, value: voice.name }))]}
          onValueChange={(name) => setVoice({ name: name || null })}
        />
        <SettingsAction label={tr("Hear it")} hint={tr("Reads a sentence in this voice")} actionLabel={tr("Play")} onPress={() => speak(`voice-test:${bot.id}`, translate(locale, "Hi, I'm {{name}}.", { name: bot.name || tr("your bot") }), bot.voice.name)} />
        <SettingsSwitch label={tr("Read replies aloud")} hint={tr("Reads each reply as it finishes, while its chat is open")} value={bot.voice.readReplies} onValueChange={(readReplies) => setVoice({ readReplies })} />
      </SettingsCard>
    </SettingsSection>
  );
}
