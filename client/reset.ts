import type { Strings } from "./i18n";

// Every reported window has its own deadline, even while well below the limit.
export function resetLabel(
  iso: string | null | undefined,
  now: number,
  text: Pick<Strings, "t" | "relative" | "language">,
) {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  if (at <= now) return text.t("resetPassed");
  const local = new Intl.DateTimeFormat(text.language, {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(at);
  return text.t("resetsIn", { time: text.relative(iso, now) }) + " · " + local;
}
