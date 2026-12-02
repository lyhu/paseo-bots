import { translate } from "./index";

export function formatRelativeTime(
  iso: string | null | undefined,
  locale: string,
  now: number = Date.now(),
): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return translate(locale, "just now");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return translate(locale, "{{count}}m ago", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return translate(locale, "{{count}}h ago", { count: hours });
  const days = Math.round(hours / 24);
  if (days < 30) return translate(locale, "{{count}}d ago", { count: days });
  return new Date(then).toISOString().slice(0, 10);
}
