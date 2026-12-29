import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Change, Result } from "../shared/contracts.ts";
import { billingKey, carriedMode, historyKey, providerOf, routeOf, type Provider } from "../shared/routes.ts";
import { accountOf, namedId, profileKey, profileName } from "../shared/priority.ts";
import { moveChat, type ModelChoice } from "./host.ts";

type Paseo = PluginHandlerContext["paseo"];
type Ref = ReturnType<Paseo["agents"]["ref"]>;
type Agent = NonNullable<Awaited<ReturnType<Ref["refresh"]>>>["agent"];
type Job = Awaited<ReturnType<Ref["backgroundWork"]["list"]>>[number];

export const handoffPrompt =
  "Continue my unfinished request from the last confirmed step. Check what already ran before acting. If the work is complete, just acknowledge the handoff.";

export function busy(agent: Agent) {
  return (
    (agent.status !== "idle" && agent.status !== "error" && agent.status !== "closed") ||
    agent.activeTurn != null ||
    agent.pendingPermissions.length > 0
  );
}

// Shells and monitors that run inside the chat's session and end with it. Paseo also lists the
// heartbeats and pull request watches it keeps for a chat, which carry on whatever happens.
export async function sessionJobs(ref: Ref): Promise<Job[]> {
  return (await ref.backgroundWork.list()).filter(({ id }) => !/^(?:daemon|heartbeat):/.test(id));
}

// The next provider reads the conversation, but nothing in it says that the jobs are gone.
export function withStoppedJobs(prompt: string, jobs: Job[]) {
  if (!jobs.length) return prompt;
  const list = jobs.map(({ description, command }) =>
    ["-", description, command && "`" + command.slice(0, 600) + "`"].filter(Boolean).join(" "),
  );
  return (
    prompt +
    "\n\nMoving this chat stopped these background jobs. Check how far each one got, and start it again if it is still needed:\n" +
    list.join("\n")
  );
}

// Store only the last model and explicit effort for this chat and provider.
// Other permission modes than "never ask", tools and provider options belong to the destination.
const modelKey = (provider: string) => "seamless-claude-accounts.model." + provider;

function modelChoice(value: unknown): ModelChoice {
  if (typeof value !== "object" || !value) return {};
  const valid = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9._:[\]-]{0,127}$/i.test(v);
  const { model, thinkingOptionId } = value as Record<string, unknown>;
  return {
    ...(valid(model) && { model }),
    ...(valid(thinkingOptionId) && { thinkingOptionId }),
  };
}

export class ChatSwitcher {
  readonly #pending = new Map<string, Promise<void>>();
  readonly #checkKey: (provider: Provider, id: string) => Promise<boolean>;
  readonly #move: typeof moveChat;

  constructor(checkKey: (provider: Provider, id: string) => Promise<boolean>, move = moveChat) {
    this.#checkKey = checkKey;
    this.#move = move;
  }
  pending(id: string) {
    return this.#pending.has(id);
  }

  async settled(id: string) {
    await this.#pending.get(id);
  }
  // A person is told to wait for running jobs. Only a chat that cannot go on otherwise stops them.
  async change(
    { agentId, from, to, prompt, fromProfile, toProfile }: Change,
    paseo: Paseo,
    { stopJobs = false } = {},
  ): Promise<Result> {
    if (this.pending(agentId)) return { status: "busy" };
    let resolve!: () => void;
    this.#pending.set(
      agentId,
      new Promise<void>((done) => {
        resolve = done;
      }),
    );
    try {
      const ref = paseo.agents.ref(agentId);
      const current = async () => (await ref.refresh())?.agent;
      const before = await current();
      if (!before || before.archivedAt || before.id !== agentId || !routeOf(before)) return { status: "unsupported" };
      if (routeOf(before) !== from || profileName(accountOf(before) ?? "") !== fromProfile)
        return { status: "changed" };
      if (from === to && fromProfile === toProfile) return { status: "ok" };
      if (to === "claude" && toProfile) return { status: "unsupported" };
      if (busy(before)) return { status: "busy" };
      if (!stopJobs && before.backgroundWork?.count && (await sessionJobs(ref)).length) return { status: "busy" };
      const provider = providerOf(to);
      const cross = provider !== before.provider;
      const key = to === provider ? null : provider;
      const target = toProfile ? namedId(to, toProfile) : null;
      if ((key || target) && !(await this.#checkKey(provider, target ?? namedId(to)))) return { status: "key" };
      const previous = before.metadata?.[billingKey] ?? null;
      const history = before.metadata?.[historyKey] ?? null;
      const model = modelKey(before.provider);
      const patch = {
        [billingKey]: key,
        [profileKey]: target,
        ...(cross && { [historyKey]: true, [model]: { ...modelChoice(before) } }),
      };
      const undo = {
        [billingKey]: previous,
        [profileKey]: before.metadata?.[profileKey] ?? null,
        ...(cross && { [historyKey]: history, [model]: before.metadata?.[model] ?? null }),
      };
      const queued = async () => {
        const q = await ref.queue.list();
        return q.held || q.items.length > 0;
      };
      if (await queued()) return { status: "busy" };
      try {
        await ref.setMetadata(patch);
        // reload() interrupts live turns. Recheck after every preparatory write, including
        // the case where another device has just sent the next prompt.
        const queueBusy = await queued();
        const live = await current();
        if (
          !live ||
          live.provider !== before.provider ||
          live.archivedAt ||
          (live.metadata?.[billingKey] ?? null) !== key ||
          (live.metadata?.[profileKey] ?? null) !== target
        )
          throw new Error("Chat changed.");
        if (queueBusy || busy(live)) {
          await ref.setMetadata(undo);
          return { status: "busy" };
        }
        if (cross) {
          const choice = {
            ...modelChoice(before.metadata?.[modelKey(provider)]),
            ...carriedMode(before.currentModeId, provider),
          };
          const response = await this.#move(agentId, provider, prompt ?? handoffPrompt, choice);
          if (response === "queued") return { status: "queued" };
        } else {
          const reopened = await ref.reload();
          if (!reopened || routeOf(reopened.agent) !== to || profileName(accountOf(reopened.agent) ?? "") !== toProfile)
            throw new Error("Reload failed.");
        }
        return { status: "ok" };
      } catch {
        // A rejected first turn may already have committed the provider switch.
        // Never send the prompt twice, or restore a different billing mode under it.
        const live = await current();
        if (cross && live?.provider === provider) return { status: "moved" };
        if (
          live?.provider === before.provider &&
          (live.metadata?.[billingKey] ?? null) === key &&
          (live.metadata?.[profileKey] ?? null) === target
        )
          await ref.setMetadata(undo);
        return { status: "failed" };
      }
    } catch {
      return { status: "failed" };
    } finally {
      this.#pending.delete(agentId);
      resolve();
    }
  }
}
