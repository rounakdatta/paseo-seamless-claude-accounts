import type { PluginHandlerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { switchRow, type Preferences, type SwitchRow } from "../shared/contracts.ts";
import { candidates } from "./routing.ts";
import { ProfileUsage } from "./codex-usage.ts";
import { accountRoute, accountOf, profileName, metered } from "../shared/priority.ts";
import { busy, sessionJobs, withStoppedJobs } from "./switch.ts";
import { WaitingTurns, type Stopped } from "./waiting.ts";
import { readCodex, withPaseo, type CodexReader } from "./host.ts";
import type { ChatSwitcher } from "./switch.ts";
import { routeOf, providerOf, type Provider, type Route } from "../shared/routes.ts";
import { room } from "../shared/usage.ts";
import type { AccountService } from "./service.ts";

// "You've hit your session limit · resets 11:30pm". Anchored and short so replies that merely
// discuss limits never match: after "limit" a notice ends, goes on with "·", "|", "—" or "(", or
// tells how to carry on ("Switch to another model", "/model", "Run /usage-credits").
const LIMIT_NOTICE =
  /^\s*(?:you'?ve|you have) (?:hit|reached) your (?:[\w'-]+ ){0,3}limit(?:\.?\s*(?:$|[·|—(])|\.\s+(?:switch to another model|see usage in settings|\/model\b|run \/usage-credits))|^\s*you'?ve hit your team'?s shared budget\b|^\s*(?:claude ai )?usage limit reached\b|^\s*you'?re out of (?:extra usage|usage credits)\b|^\s*your org(?:anization)? is out of usage\b|^\s*[\w. -]{1,40} requires usage credits\. switch models\b/i;
const NOTICE_MAX_LENGTH = 300;

// Chats hitting the limit within this window follow the switch already made.
const SETTLE_MS = 90_000;
// Caps resumes per chat so a loop cannot drain every account.
const RESUME_EVERY_MS = 3 * 60_000;
// Leaving a session ends the jobs in it. A build or test run gets this long from its start to
// finish first; what runs longer is mostly watching something, and is not worth stopping for.
const JOB_MS = 10 * 60_000;

export function isLimitNotice(text: string): boolean {
  return text.length <= NOTICE_MAX_LENGTH && LIMIT_NOTICE.test(text.replaceAll("’", "'"));
}

type PaseoApi = PluginHandlerContext["paseo"];
type Ref = ReturnType<PaseoApi["agents"]["ref"]>;
type Outcome = PluginTurnOutcome;
type Item = { type: string; text?: string; message?: string };

// Paseo 0.22 passes on why Claude stopped, however a notice is worded. Errors of the API itself,
// such as a busy server, share these codes but say "API Error".
function stoppedForLimit({ code, message }: { code?: string; message: string }) {
  return (
    isLimitNotice(message) || (/^(?:rate_limit|billing_error)$/.test(code ?? "") && !/\bAPI Error\b/i.test(message))
  );
}

export function hitLimit(outcome: Outcome, items: readonly Item[]): boolean {
  if (outcome.kind === "canceled") return false;
  if (outcome.kind === "failed" && stoppedForLimit(outcome.error)) return true;
  for (const item of [...items].reverse()) {
    if (item.type === "user_message") return false;
    if (item.type === "assistant_message" || item.type === "error" || item.type === "notification") {
      return isLimitNotice(item.text ?? item.message ?? "");
    }
  }
  return false;
}

export function codexLimited(outcome: Outcome) {
  if (outcome.kind !== "failed") return false;
  return (
    // Codex gives the second code for every limit of a plan, however it words the notice.
    ["usage_limit_reached", "usageLimitExceeded"].includes(outcome.error.code ?? "") ||
    /^exceeded retry limit, last status: 429 Too Many Requests\b/i.test(outcome.error.message.trim()) ||
    /^(?:you(?:['’]ve| have)? hit your (?:usage limit|spend cap)[. ·]|usage limit reached\b)/i.test(
      outcome.error.message.trim(),
    )
  );
}

function automatic(prefs: Preferences) {
  return prefs.autoSwitch && prefs.autoContinue && prefs.crossProvider;
}
type Turn = {
  agent: {
    id: string;
    provider: string;
    workspaceId: string | null;
    metadata?: Record<string, unknown>;
    background?: boolean;
  };
  outcome: Outcome;
  turnId?: string | null;
};
type Pending = Stopped & { paseo: PaseoApi };

export function keyLimited(outcome: Outcome, items: Item[]) {
  if (outcome.kind === "canceled") return false;
  if (
    outcome.kind === "failed" &&
    ["insufficient_quota", "billing_hard_limit_reached", "invalid_api_key", "rate_limit_exceeded"].includes(
      outcome.error.code ?? "",
    )
  )
    return true;
  const item = items.at(-1);
  const message =
    outcome.kind === "failed"
      ? outcome.error.message
      : item?.type === "assistant_message" || item?.type === "error"
        ? (item.text ?? item.message)
        : "";
  if (!message || message.length > 2048) return false;
  const envelope = /^API Error: (?:400|401|402|403|429) (\{.*\})$/i.exec(message.trim());
  if (envelope) {
    try {
      const error = JSON.parse(envelope[1]).error;
      if (typeof error?.message !== "string" || error.message.startsWith("API Error:")) return false;
      return keyLimited({ kind: "failed", error: { message: error.message, code: error.code } }, []);
    } catch {
      return false;
    }
  }
  return (
    message.length < 600 &&
    /^(?:API Error: (?:40[0123] )?(?:[·-] )?)?(?:credit balance is too low|your credit balance is too low|you exceeded your current quota|quota exceeded[.] check your plan and billing details|invalid api key|insufficient_quota)\b/i.test(
      message.trim(),
    )
  );
}

export class Failover {
  readonly #switcher?: Pick<ChatSwitcher, "change">;
  readonly profiles: ProfileUsage;
  readonly #codex: CodexReader;
  readonly #service: AccountService;
  readonly #preferences: () => Promise<Preferences>;
  readonly #projectOf: (workspaceId: string | null, paseo: PaseoApi) => Promise<string | null>;
  #moved = new Map<string, { at: number; from: string | null; to: string | null; nextReset: string | null }>();
  #resumedAt = new Map<string, number>();
  #queue: Promise<unknown> = Promise.resolve();
  #moving: Promise<unknown> = Promise.resolve();

  constructor(
    service: AccountService,
    preferences: () => Promise<Preferences>,
    projectOf: (workspaceId: string | null, paseo: PaseoApi) => Promise<string | null>,
    switcher?: Pick<ChatSwitcher, "change">,
    codex: CodexReader = (force) => readCodex(service.store.paths, force),
    profiles = new ProfileUsage(service.store.paths),
  ) {
    this.profiles = profiles;
    this.#switcher = switcher;
    this.#codex = codex;
    this.#service = service;
    this.#storage = new WaitingTurns(service.store.paths.data);
    this.#loaded = this.#storage.read().then(({ turns, blocked }) => {
      for (const job of turns) {
        this.#waiting.set(job.id, job);
        this.#last.set(job.id, job.turnId);
      }
      for (const [id, until] of blocked) this.#blocked.set(id, until ?? Number.POSITIVE_INFINITY);
    });
    this.#preferences = preferences;
    this.#projectOf = projectOf;
  }

  // One chain per chat. A quota error on a new destination must advance again,
  // while duplicate notifications about the same failed turn must do nothing.
  #last = new Map<string, string>();
  #latest = new Map<string, string>();
  #started = new Map<string, { turnId: string; source: string }>();
  #expected = new Map<string, string>();
  #blocked = new Map<string, number>();
  readonly #storage: WaitingTurns;
  readonly #loaded: Promise<void>;
  #disposed = false;
  #retrying = false;
  #waiting = new Map<string, Stopped & { paseo?: PaseoApi }>();
  #tasks = new Map<string, Promise<void>>();

  #serial(id: string, run: () => Promise<void>) {
    const before = this.#tasks.get(id) ?? Promise.resolve();
    const task = before
      .catch(() => undefined)
      .then(run)
      .finally(() => {
        if (this.#tasks.get(id) === task) this.#tasks.delete(id);
      });
    this.#tasks.set(id, task);
    return task;
  }

  async started(id: string, turnId: string | null, claude = true) {
    if (turnId) this.#latest.set(id, turnId);
    await this.cancelWaiting(id);
    const source = claude ? await this.#service.touch(id) : undefined;
    if (source && turnId) this.#started.set(id, { turnId, source });
  }

  async cancelWaiting(id: string) {
    await this.#loaded;
    if (this.#waiting.delete(id)) await this.#save();
  }
  async cancel(id: string) {
    this.#expected.delete(id);
    await this.cancelWaiting(id);
  }
  dispose() {
    this.#disposed = true;
  }
  async changed(account: string) {
    await this.#loaded;
    this.profiles.invalidate(account);
    this.#blocked.delete(account);
    await this.retry();
  }
  #save() {
    return this.#storage
      .save(this.#waiting.values(), this.#blocked)
      .catch(() => console.error("Could not save waiting chats."));
  }
  blocked() {
    return [...this.#blocked].filter(([, until]) => Date.now() < until).map(([id]) => id);
  }
  async retry() {
    await this.#loaded;
    if (this.#disposed || !this.#waiting.size || this.#retrying) return;
    this.#retrying = true;
    try {
      const entries = [...this.#waiting];
      const check = (id: string, job: Stopped & { paseo?: PaseoApi }, host?: PaseoApi) =>
        this.#serial(id, async () => {
          const paseo = job.paseo ?? host;
          if (!paseo || this.#disposed || this.#waiting.get(id) !== job) return;
          const prefs = await this.#preferences();
          if (!automatic(prefs)) return this.cancel(id);
          await this.#route({ ...job, paseo }, prefs, true);
        }).catch(() => console.error("Could not check a waiting chat."));
      const run = async (host?: PaseoApi) => {
        await Promise.all(entries.map(([id, job]) => check(id, job, host)));
      };
      if (entries.some(([, job]) => !job.paseo)) await withPaseo(run);
      else await run();
    } catch {
      console.error("Could not reconnect to check waiting chats.");
    } finally {
      this.#retrying = false;
    }
  }
  async #options(
    workspace: string,
    prefs: Preferences,
    force: boolean,
    { localClaude, picked }: { localClaude?: string | null; picked?: Provider } = {},
  ) {
    for (const [id, until] of this.#blocked) if (Date.now() >= until) this.#blocked.delete(id);
    // A raised cap brings an account back before its reset.
    if (this.#blocked.size > 0) {
      const { accounts } = await this.#service.list();
      for (const { id, exhaustedUntil, usage } of accounts) {
        if (exhaustedUntil === null && room(usage) === "credits") this.#blocked.delete(id);
      }
    }
    return candidates(this.#service, this.#codex, workspace, {
      profiles: this.profiles,
      excluded: new Set(this.#blocked.keys()),
      paid: prefs.apiFallback,
      force,
      localClaude,
      picked,
    });
  }

  // A new chat stays on the provider picked for it while one of its accounts may have room, but
  // never spends on a key out of turn to do so. Otherwise it follows the order.
  async first(workspace: string, paseo: PaseoApi, picked: Provider) {
    await this.#loaded;
    const prefs = await this.#preferences();
    if (!automatic(prefs) || !(await this.#known(workspace, paseo))) return null;
    const ids = await this.#options(workspace, prefs, false, { picked });
    const id = ids.find((id, i) => providerOf(accountRoute(id)) === picked && (i === 0 || !metered(id))) ?? ids[0];
    if (!id) return null;
    const latest = await this.#preferences();
    if (!automatic(latest) || (!latest.apiFallback && metered(id))) return null;
    return { route: accountRoute(id), id };
  }
  async #known(workspace: string, paseo: PaseoApi) {
    if ((await this.#service.rules.read()).projectOf[workspace]) return true;
    const project = await this.#projectOf(workspace, paseo);
    if (!project) return false;
    await this.#service.know([], { [workspace]: project });
    return true;
  }

  // The newest row that belongs to a turn or starts one, and whether the chat has changed provider
  // without a turn since. Paseo can append an untagged system error after a failed turn.
  async #tail(ref: Ref) {
    const { entries } = await ref.timeline.refetch({ direction: "tail", limit: 12 });
    const newest = (...types: string[]) =>
      entries.findLast(({ turnId, item }) => turnId != null || types.includes(item.type));
    const row = newest("provider_switch", "user_message");
    return {
      seen: row?.turnId ?? row?.item.type,
      unstarted: newest("provider_switch")?.item.type === "provider_switch",
    };
  }

  // Whether a stopped chat can go on now. It is forgotten as soon as someone or something else went
  // on with it. One that is only busy, as while Paseo still works on a move, stays for the next check.
  async #ready(job: Pending, route: Route, account = job.row.from) {
    const ref = job.paseo.agents.ref(job.id);
    const { seen } = await this.#tail(ref);
    // A turn that Claude starts by itself, when a subagent ends, can fail without leaving a row:
    // then the row to watch is an earlier one, unless another turn has started since.
    job.seen ??= this.#latest.get(job.id) === job.turnId && seen !== "user_message" ? seen : job.turnId;
    const agent = (await ref.refresh())?.agent;
    // Paseo refuses to list the queue of an archived chat.
    const queue = agent && !agent.archivedAt ? await ref.queue.list() : null;
    if (
      seen === job.seen &&
      agent &&
      queue &&
      !queue.held &&
      !queue.items.length &&
      agent.workspaceId === job.workspace &&
      routeOf(agent) === route &&
      (route === "claude" || accountOf(agent) === account)
    )
      return !busy(agent);
    await this.cancel(job.id);
    return false;
  }

  // Paseo starts Codex for one chat at a time, and turns away a chat that waits over a minute for
  // it. So chats that stop together move one after the other.
  #move(job: Pending, target: string, prompt: string) {
    const { id, paseo, from, row } = job;
    const run = this.#moving.then(async () => {
      if (this.#disposed || !this.#switcher || !(await this.#ready(job, from))) return "busy";
      const jobs = await sessionJobs(paseo.agents.ref(id)).catch(() => []);
      if (jobs.some(({ startedAt }) => Date.now() - Date.parse(startedAt) < JOB_MS)) return "jobs";
      const fromProfile = profileName(row.from),
        toProfile = profileName(target);
      const { status } = await this.#switcher.change(
        {
          agentId: id,
          from,
          to: accountRoute(target),
          prompt: withStoppedJobs(prompt, jobs),
          ...(fromProfile && { fromProfile }),
          ...(toProfile && { toProfile }),
        },
        paseo,
        { stopJobs: true },
      );
      return status;
    });
    this.#moving = run.catch(() => undefined);
    return run;
  }

  async #note(ref: Ref, data: SwitchRow) {
    await ref.timeline.append({
      type: "plugin",
      id: "account-switch-" + Date.now(),
      kind: switchRow.kind,
      version: switchRow.version,
      data,
    });
  }

  async #route(job: Pending, prefs: Preferences, retry: boolean) {
    const { id, workspace, paseo } = job;
    const ref = paseo.agents.ref(id);
    if (retry) {
      // A move can take without its first turn, or only after its answer was due. The chat then goes
      // on from where it is now: Paseo adds the conversation to its next message.
      const agent = (await ref.refresh())?.agent;
      const route = agent && routeOf(agent);
      if (!route) return this.cancel(id);
      const { seen, unstarted } = await this.#tail(ref);
      if (unstarted) job = { ...job, from: route, row: { ...job.row, from: accountOf(agent) ?? "" }, seen };
    }
    const { from, row } = job;
    if (!(await this.#ready(job, from))) return;
    const known = await this.#known(workspace, paseo);
    const options = known
      ? await this.#options(workspace, prefs, !retry, {
          localClaude: !retry && from === "claude" ? row.to : undefined,
        })
      : [];
    if (this.#disposed || this.#waiting.get(id)?.turnId !== job.turnId) return;
    if (!(await this.#ready(job, from))) return;
    const latest = await this.#preferences();
    if (!automatic(latest)) return this.cancel(id);
    let finishing = false;
    for (const target of options) {
      if (!latest.apiFallback && metered(target)) continue;
      const to = accountRoute(target);
      if (!retry && target === row.from) continue;
      if (to !== from || (from !== "claude" && target !== row.from)) {
        const status = await this.#move(job, target, prefs.continuePrompt);
        finishing = status === "jobs";
        if (finishing) break;
        if (status === "key" || status === "failed") {
          if (await this.#ready(job, from)) continue;
          return;
        }
        // Paseo may still be working on it. The next check looks at what became of the chat.
        if (status === "busy" || status === "moved") return;
        if (status !== "ok") return this.cancel(id);
      }
      this.#expected.set(id, target);
      // Cross-provider switching already sends the request. A switch of
      // credentials within one provider only reloads the session.
      if (providerOf(from) !== providerOf(to)) return this.cancelWaiting(id);
      if (!(await this.#ready(job, to, target))) return;
      if (target !== row.from) await this.#note(ref, { ...row, to: target, nextReset: null }).catch(() => undefined);
      await ref.send(prefs.continuePrompt, { activeTurnBehavior: "queue" });
      if (to === "claude") this.#service.noteResumed(target, 1);
      return this.cancelWaiting(id);
    }
    if (retry) return;
    await this.#save();
    await this.#note(ref, { ...row, to: null, waiting: true, ...(finishing && { jobs: true }) });
  }

  onTurnEnded(event: Turn, paseo: PaseoApi) {
    return this.#serial(event.agent.id, () => this.#ended(event, paseo));
  }
  async #ended(event: Turn, paseo: PaseoApi) {
    await this.#loaded;
    const from = routeOf(event.agent);
    const { id, workspaceId } = event.agent;
    if (!from || (event.turnId && this.#last.get(id) === event.turnId)) return;
    // A turn that could not start comes without an ID. If it was the first one after a move, the
    // chat still has to go on.
    if (!event.turnId && event.outcome.kind === "failed" && this.#waiting.has(id)) return;
    const prefs = await this.#preferences();
    const ordered = automatic(prefs) && !!this.#switcher && !event.agent.background;
    const api = from !== providerOf(from);
    const started = this.#started.get(id);
    this.#started.delete(id);
    const expected = started && started.turnId === event.turnId ? started.source : this.#expected.get(id);
    await this.cancel(id);
    if (!prefs.autoSwitch || event.outcome.kind === "canceled" || (api && !(ordered && prefs.apiFallback))) return;
    const ref = paseo.agents.ref(id);
    const claude = providerOf(from) === "claude";
    const limited = (items: Item[]) =>
      (claude ? hitLimit(event.outcome, items) : codexLimited(event.outcome)) ||
      (api && keyLimited(event.outcome, items));
    if (!limited([])) {
      // Claude Code can also end a turn normally, with the notice in place of an answer.
      if (!claude) return;
      const page = await ref.timeline.refetch({ direction: "tail", limit: 8 });
      const items = page.entries
        .filter((e) => event.turnId == null || e.turnId === event.turnId)
        .map((e) => e.item as Item);
      if (!limited(items)) return;
    }
    const row: SwitchRow = { from: accountOf(event.agent) ?? "", to: null, reason: "limit", nextReset: null };
    const job =
      ordered && workspaceId && event.turnId
        ? { id, paseo, workspace: workspaceId, turnId: event.turnId, from, row }
        : null;
    if (job) {
      // Save it before asking Paseo or a provider for anything. A call that fails, or a plugin
      // reload, then only delays this chat until the next check.
      this.#last.set(id, job.turnId);
      this.#waiting.set(id, job);
      await this.#save();
      if (!(await this.#ready(job, from))) return;
    }
    if (from === "claude") {
      const project = await this.#projectOf(workspaceId, paseo);
      const scope = await this.#service.scopeOfAgent(id, workspaceId, project);
      const decision = await this.#switchAfterLimit(scope, !prefs.returnToPriority, expected);
      row.from = decision.from ?? "";
      row.to = decision.to;
      row.nextReset = decision.nextReset;
      if (row.from && job) {
        const until = (await this.#service.list()).accounts.find((a) => a.id === row.from)?.exhaustedUntil;
        if (until) this.#blocked.set(row.from, Date.parse(until));
      }
    } else if (!job) return;
    else {
      const rate =
        event.outcome.kind === "failed" &&
        (/^rate_limit/.test(event.outcome.error.code ?? "") || /\b429\b/.test(event.outcome.error.message));
      this.#blocked.set(row.from, api && !rate ? Number.POSITIVE_INFINITY : Date.now() + RESUME_EVERY_MS);
    }
    if (job) return this.#route(job, prefs, false);
    // Legacy Claude-only switching also covers older hosts without turn IDs.
    await this.#note(ref, row);
    const now = Date.now();
    if (!row.to || !prefs.autoContinue || now - (this.#resumedAt.get(id) ?? 0) < RESUME_EVERY_MS) return;
    this.#resumedAt.set(id, now);
    await ref.send(prefs.continuePrompt, { activeTurnBehavior: "queue" });
    this.#service.noteResumed(row.to, 1);
  }
  #switchAfterLimit(
    scope: string | null,
    sticky: boolean,
    expected?: string,
  ): Promise<{ from: string | null; to: string | null; nextReset: string | null }> {
    const run = this.#queue.then(async () => {
      const now = Date.now();
      const key = scope ?? "";
      const settled = (current: string | null) => {
        const last = this.#moved.get(key);
        return last !== undefined && now - last.at < SETTLE_MS && (last.to === current || last.from === current)
          ? { from: last.from, to: last.to, nextReset: last.nextReset }
          : null;
      };
      const { before, after, ...result } = await this.#service.failover(scope, sticky, {
        now,
        settled,
        source: expected,
      });
      if (before === after) return result;
      const note = (moved: string, from: string | null, to: string | null) => {
        if (from !== to) this.#moved.set(moved, { at: now, from, to, nextReset: null });
      };
      note("", before.default, after.default);
      for (const [moved, id] of Object.entries(after.scopes)) note(moved, before.scopes[moved] ?? before.default, id);
      this.#moved.set(key, { at: now, ...result });
      return result;
    });
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async rebalance(): Promise<boolean> {
    const prefs = await this.#preferences();
    if (!prefs.preemptive && !prefs.returnToPriority) return false;
    const below = prefs.preemptive ? { session: prefs.sessionThreshold, week: prefs.weekThreshold } : undefined;
    const run = this.#queue.then(() => this.#service.rebalance({ below, returnToPriority: prefs.returnToPriority }));
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
