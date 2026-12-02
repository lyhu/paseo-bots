import type { PluginTheme } from "@getpaseo/plugin";
import { SettingsAction, SettingsInput, SettingsSelect, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { PALETTE_COUNT } from "../../shared/pixel";
import { pickFileHandles, squareImage } from "../web";
import { translate, useT } from "../i18n";

// The picture controls bot avatars and team logos share.

type Colors = PluginTheme["colors"];

/** Pictures are stored with the bot or team, so they're scaled down to this many pixels. */
export const PICTURE_SIZE = 192;
const IMAGE_URL = /^(https?:\/\/\S+|data:image\/\S+)$/i;
const MAX_UPLOAD = 20 * 1024 * 1024;

/** Picks an image file (web) and returns it as a square data URL; null when nothing was picked. */
export async function pickPicture(locale = "en"): Promise<string | null> {
  const [file] = await pickFileHandles({ accept: "image/png,image/jpeg,image/webp,image/gif", multiple: false });
  if (!file) return null;
  if (file.size > MAX_UPLOAD) throw new Error(translate(locale, "Pick a picture under 20 MB."));
  return squareImage(`data:${file.mimeType};base64,${await file.readBase64()}`, PICTURE_SIZE);
}

/** The generated picture's colour: automatic, or one of the palettes. */
export function ColourRow({ colors, value, onChange }: { colors: Colors; value: number | null; onChange(palette: number | null): void }) {
  const tr = useT();
  return <SettingsSelect label={tr("Colour")} value={value === null ? "automatic" : String(value)} options={[
    { label: tr("Automatic"), value: "automatic" },
    ...Array.from({ length: PALETTE_COUNT }, (_, index) => ({ label: tr("Colour {{index}}", { index: index + 1 }), value: String(index) })),
  ]} onValueChange={(next) => onChange(next === "automatic" ? null : Number(next))} />;
}

/** A stored custom picture with Remove, or the Image URL field. */
export function PictureSource(props: { colors: Colors; imageUrl: string | null; hint: string; placeholder: string; onChange(imageUrl: string | null): void }) {
  const tr = useT();
  if (props.imageUrl?.startsWith("data:")) return <SettingsAction label={tr("Image")} hint={tr("Custom picture")} actionLabel={tr("Remove")} onPress={() => props.onChange(null)} />;
  return <ImageUrlField {...props} />;
}

function ImageUrlField({ colors, imageUrl, hint, placeholder, onChange }: { colors: Colors; imageUrl: string | null; hint: string; placeholder: string; onChange(imageUrl: string | null): void }) {
  const tr = useT();
  const [text, setText] = useState(imageUrl ?? "");
  const input = useRef<SettingsInputHandle>(null);
  const applied = useRef(imageUrl);
  useEffect(() => {
    if (applied.current === imageUrl) return;
    applied.current = imageUrl;
    setText(imageUrl ?? "");
    input.current?.replaceText(imageUrl ?? "");
  }, [imageUrl]);
  return (
    <SettingsInput
      ref={input}
      label={tr("Image URL")}
      hint={hint}
      error={text.trim() && !IMAGE_URL.test(text.trim()) ? tr("Use an https:// or data:image URL") : null}
      initialValue={text}
      placeholder={placeholder}
      onChangeText={(url) => {
        setText(url);
        const trimmed = url.trim();
        if (!trimmed || IMAGE_URL.test(trimmed)) {
          applied.current = trimmed || null;
          onChange(trimmed || null);
        }
      }}
    />
  );
}
