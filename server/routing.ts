import type { CodexUsage } from "../shared/contracts.ts";
import { accountRoute, codexPlan, keyId, priority, metered } from "../shared/priority.ts";
import { providerOf, type Provider } from "../shared/routes.ts";
import { peak, planWindows } from "../shared/usage.ts";
import { codexConnected } from "./profiles.ts";
import type { ProfileUsage } from "./codex-usage.ts";
import { hasKey } from "./keys.ts";
import { allows } from "./policy.ts";
import type { AccountService } from "./service.ts";
import type { readCodex } from "./host.ts";

const fresh = (time: string) => Date.parse(time) > Date.now() - 5 * 60_000;
export function codexCapacity(report: CodexUsage | null) {
  if (!report || !fresh(report.fetchedAt)) return "unknown";
  const windows = planWindows(report.windows);
  if (!windows.some((w) => w.id === "five_hour" || w.id === "weekly") || windows.some((w) => w.percent < 0))
    return "unknown";
  return windows.some((w) => w.percent >= 100) ? "full" : "available";
}

// The Claude service already resolves projects, workspace pins and concurrent
// moves. Only its actual destination can receive a continuation.
export async function candidates(
  service: AccountService,
  read: typeof readCodex,
  workspace: string,
  options: {
    profiles: ProfileUsage;
    excluded: Set<string>;
    paid: boolean;
    force: boolean;
    localClaude?: string | null;
    picked?: Provider;
  },
) {
  const paths = service.store.paths;
  const { excluded, paid, force, localClaude, picked } = options;
  const needCodex = !excluded.has(codexPlan);
  const [connected, claudeKey, codexKey, named] = await Promise.all([
    needCodex && codexConnected(paths),
    paid && hasKey(paths, "claude"),
    paid && hasKey(paths, "codex"),
    options.profiles.list(force),
  ]);
  const { accounts, current, rules } = await service.routingLane(
    workspace,
    force && localClaude === undefined,
    excluded,
  );
  const eligible = accounts.filter(
    (a) => a.status === "ready" && !a.exhaustedUntil && !excluded.has(a.id) && allows(rules, a.id, workspace),
  );
  const plans: string[] = [];
  const unknown = new Set<string>();
  for (const account of eligible) {
    const reading = peak(account.usage);
    const known = account.usage && fresh(account.usage.fetchedAt) && reading !== null;
    if (known && reading >= 100) continue;
    if (current === account.id && (known || account.id === localClaude)) {
      plans.push(account.id);
    } else unknown.add(account.id);
  }
  if (needCodex) {
    // Paseo can take half a minute to answer. A new chat whose provider has an account skips it.
    const settled = picked === "codex" ? connected : !!picked && plans.length + unknown.size > 0;
    const report = settled ? null : await read(force).catch(() => null);
    const capacity = codexCapacity(report);
    if (capacity === "available") plans.push(codexPlan);
    else if (capacity === "unknown" && (connected || report)) unknown.add(codexPlan);
  }
  for (const { id, usage, stale } of named) {
    if (excluded.has(id)) continue;
    if (metered(id)) {
      if (paid) plans.push(id);
      continue;
    }
    const capacity = stale ? "unknown" : codexCapacity(usage);
    if (capacity === "available") plans.push(id);
    if (capacity === "unknown") unknown.add(id);
  }
  if (paid) {
    if (claudeKey) plans.push(keyId("claude"));
    if (codexKey) plans.push(keyId("codex"));
  }
  // A missing reading must never promote a lower paid key past a plan.
  // A key explicitly placed above it is eligible on its own merits.
  // It does not rule out the provider picked for a new chat either.
  let uncertain = false;
  return priority(rules.order, [...plans, ...unknown]).filter((id) => {
    if (unknown.has(id)) {
      uncertain = true;
      return providerOf(accountRoute(id)) === picked;
    }
    return !excluded.has(id) && !(uncertain && metered(id));
  });
}
