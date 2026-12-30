interface Window {
  percent: number;
  resetsAt?: string | null;
}

interface Reading {
  fiveHour: Window | null;
  week: Window | null;
  models?: (Window & { model: string })[];
  extra?: { enabled: boolean | null; stopped: boolean; percent: number | null };
}

// Model windows are left out: a full one only stops chats on that model, and the chat that runs
// into it says so.
export function peak(usage: Reading | null): number | null {
  if (usage === null) return null;
  const values = [usage.fiveHour?.percent, usage.week?.percent].filter((value): value is number => value !== undefined);
  return values.length === 0 ? null : Math.max(...values);
}

/**
 * What an account's next message would run on. Once a window is used up, Claude bills the account's
 * credits and chats go on, up to its monthly cap. A missing reading counts as the plan: trying an
 * account beats stopping.
 */
export function room(usage: Reading | null): "plan" | "credits" | "none" {
  if ((peak(usage) ?? 0) < 100) return "plan";
  const extra = usage?.extra;
  return extra?.enabled === true && !extra.stopped && (extra.percent ?? 0) < 100 ? "credits" : "none";
}

// A used-up spend cap only stops credits bought on top of a Codex plan. The plan's own windows
// still say whether it has room.
export function planWindows<W extends { id: string; summary: boolean }>(windows: W[]) {
  return windows.filter((w) => w.summary && w.id !== "individual_limit");
}

// An idle account's last reading can predate a reset; a window that has reset is empty again.
export function settle<T extends Reading | null>(usage: T, now: number): T {
  if (usage === null) return usage;
  const reset = <W extends Window | null>(value: W): W =>
    value !== null && value.resetsAt != null && Date.parse(value.resetsAt) <= now
      ? ({ ...value, percent: 0, resetsAt: null } as W)
      : value;
  return {
    ...usage,
    fiveHour: reset(usage.fiveHour),
    week: reset(usage.week),
    ...(usage.models === undefined ? {} : { models: usage.models.map(reset) }),
  };
}

// Some plans (Ultra with a verified account) have no 5-hour window: the endpoint answers
// `five_hour: null` next to a weekly window, or a spend-only response. Only the former proves the absence of a session limit.
export function noSessionLimit(usage: Reading | null): boolean {
  return usage !== null && usage.fiveHour === null && usage.week !== null;
}
