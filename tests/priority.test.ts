import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
import { billingKey, providerOf, type Provider, type Route } from "../shared/routes.ts";
import { balanceAmount } from "../shared/balances.ts";
import { configured, priority, codexPlan, keyId } from "../shared/priority.ts";
import { preferences, type Change, type Result, type SwitchRow } from "../shared/contracts.ts";
import { Failover, codexLimited, keyLimited } from "../server/failover.ts";
import { saveKey } from "../server/keys.ts";
import { WaitingTurns } from "../server/waiting.ts";
import { addProfile, codexLogin, fixture, service, setLive } from "./helpers.ts";

const claudeKey = keyId("claude"),
  codexKey = keyId("codex");
const now = () => new Date().toISOString();

test("enrollment preserves setup order, appends fallback keys and honors a deliberate promotion", () => {
  const all = configured(["second", "first"], true, { claude: true, codex: true });
  assert.deepEqual(priority([], all), ["second", "first", codexPlan, claudeKey, codexKey]);
  assert.deepEqual(priority(["first", codexKey, "first", "deleted"], all), [
    "first",
    "second",
    codexPlan,
    codexKey,
    claudeKey,
  ]);
  const custom = [codexKey, "second", codexPlan, claudeKey, "first"];
  assert.deepEqual(priority(custom, all), custom);
});
test("credit amounts stay precise until presentation", () => {
  assert.equal(balanceAmount(1034.3781239, "credits", "en"), "1,034.38");
  assert.equal(balanceAmount(0, "credits", "en"), "0");
  assert.equal(balanceAmount(0.000031, "usd", "en"), "<$0.01");
  assert.equal(balanceAmount(13.4, "usd", "es"), "$13,40");
  assert.equal(balanceAmount(3, "requests", "en"), "3 requests");
});
test("only a terminal provider error counts as a retry limit", () => {
  const failed = (message: string) => ({ kind: "failed" as const, error: { message } });
  assert.ok(codexLimited(failed("exceeded retry limit, last status: 429 Too Many Requests. Try again later.")));
  assert.ok(!codexLimited(failed("exceeded retry limit, last status: 500 Server Error")));
  assert.ok(keyLimited(failed("Your credit balance is too low to access this API."), []));
  assert.ok(!keyLimited({ kind: "canceled", reason: "cancelled" }, [{ type: "error", message: "Invalid API key" }]));
  assert.ok(!keyLimited({ kind: "completed" }, [{ type: "user_message", text: "Invalid API key" }]));
  assert.ok(!keyLimited(failed("We should handle insufficient_quota"), []));
});
async function setup(t: TestContext, second = false, five = 10) {
  const f = await fixture();
  t.after(f.cleanup);
  const email = "first@example.test";
  await addProfile(f.home, "one", { email });
  if (second) await addProfile(f.home, "two", { email: "other@example.test" });
  await setLive(f.home, { email });
  const { service: s } = service(f, {
    ["at-" + email]: { five, week: 20 },
    "at-other@example.test": { five: 30, week: 40 },
  });
  await s.know(["project"], { ws: "project" });
  await s.laneFor("ws");
  await saveKey(f.store.paths, "claude", "sk-ant-synthetic-credential");
  await saveKey(f.store.paths, "codex", "sk-synthetic-credential");
  const prefs = preferences.schema.parse({ crossProvider: true, apiFallback: true });
  const report = {
    plan: "test",
    fetchedAt: now(),
    windows: [{ id: "five_hour", label: "short", percent: 7, resetsAt: null, summary: true }],
    balances: [],
  };
  const changes: Change[] = [];
  const sent: string[] = [];
  const notes: SwitchRow[] = [];
  const state = {
    turnId: "t1",
    route: "claude" as Route,
    held: false,
    running: false,
    archived: false,
    reads: 0,
    broken: false,
    silent: false,
    rows: null as { turnId?: string; item: { type: string } }[] | null,
    move: (to: Route): Result["status"] => {
      state.route = to;
      return "ok";
    },
    jobs: [] as { id: string; description: string; command: string; startedAt: string }[],
  };
  const agent = () => ({
    id: "chat",
    provider: providerOf(state.route),
    workspaceId: "ws",
    metadata: state.route.endsWith("-key") ? { [billingKey]: providerOf(state.route) } : {},
    status: state.running ? "running" : "idle",
    backgroundWork: { count: state.jobs.length },
    pendingPermissions: [],
    archivedAt: state.archived ? now() : null,
  });
  const paseo: any = {
    agents: {
      ref: () => ({
        refresh: async () => {
          if (state.broken) throw new Error("Paseo did not answer.");
          return { agent: agent() };
        },
        queue: {
          list: async () => {
            if (state.archived) throw new Error("Agent is archived: chat");
            return { items: [], held: state.held };
          },
        },
        backgroundWork: { list: async () => state.jobs },
        send: async (message: string) => {
          sent.push(message);
        },
        timeline: {
          refetch: async () => ({
            entries: state.rows ?? [{ turnId: state.turnId, item: { type: "user_message" } }],
          }),
          append: async ({ data }: { data: SwitchRow }) => {
            if (state.silent) throw new Error("Only plugin sessions can append plugin timeline items");
            notes.push(data);
          },
        },
      }),
    },
  };
  const router = new Failover(
    s,
    async () => prefs,
    async () => "project",
    {
      change: async (input) => {
        changes.push(input);
        return { status: state.move(input.to) };
      },
    },
    async () => {
      state.reads++;
      return report;
    },
  );
  const fail = (turnId: string, route: Route, newest = turnId) => {
    state.turnId = newest;
    state.route = route;
    return router.onTurnEnded(
      {
        agent: agent(),
        turnId,
        outcome: {
          kind: "failed",
          error: {
            message: route.endsWith("-key")
              ? "Invalid API key"
              : route === "claude"
                ? "You've hit your session limit"
                : "Usage limit reached",
          },
        },
      },
      paseo,
    );
  };
  const first = async (picked: Provider) => (await router.first("ws", paseo, picked))?.route ?? null;
  return { f, s, prefs, report, router, changes, sent, notes, state, agent, paseo, first, fail };
}

test("a new chat stays on the picked provider and never waits for a usage report", async (t) => {
  const { f, s, state, first } = await setup(t);
  await codexLogin(f.home);
  for (const order of [
    ["one", codexPlan, codexKey, claudeKey],
    [codexPlan, "one", codexKey, claudeKey],
  ]) {
    await s.reorder(order);
    assert.equal(await first("claude"), "claude");
    assert.equal(await first("codex"), "codex");
  }
  assert.equal(state.reads, 0);
});
test("new chats, workspace restrictions, key opt-out, stale readings and paid promotion", async (t) => {
  const { s, prefs, report, first } = await setup(t);
  assert.equal(await first("claude"), "claude");
  await s.reorder([claudeKey, codexPlan, "one", codexKey]);
  assert.equal(await first("claude"), "claude-key");
  prefs.apiFallback = false;
  assert.equal(await first("claude"), "claude");
  prefs.apiFallback = true;
  await s.use("one");
  assert.deepEqual((await s.rules.read()).order, ["one", claudeKey, codexPlan, codexKey]);
  await s.rules.update((r) => {
    r.workspaces.ws = ["restricted"];
  });
  assert.equal(await first("claude"), "claude-key");
  await s.reorder(["one", codexPlan, codexKey, claudeKey]);
  assert.equal(await first("claude"), "codex");
  // Better a plan that cannot be read than none, and never the paid key below it.
  report.fetchedAt = new Date(0).toISOString();
  assert.equal(await first("claude"), "codex");
  report.fetchedAt = now();
  report.windows[0].percent = 100;
  assert.equal(await first("claude"), "codex-key");
  prefs.crossProvider = false;
  assert.equal(await first("claude"), null);
});
test("interleaved order continues Claude to Codex to another Claude profile", async (t) => {
  const { s, changes, fail, sent } = await setup(t, true);
  await s.reorder(["one", codexPlan, "two", codexKey, claudeKey]);
  await fail("a", "claude");
  await fail("b", "codex");
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex", "claude"],
  );
  assert.equal((await s.list()).accounts.find((a) => a.active)?.id, "two");
  assert.deepEqual(sent, []);
});
test("two rapid Claude limits advance twice even inside the concurrent chat window", async (t) => {
  const { s, changes, fail, sent } = await setup(t, true);
  await s.reorder(["one", "two", codexPlan, claudeKey, codexKey]);
  await fail("a", "claude");
  await fail("b", "claude");
  assert.deepEqual(sent, ["continue"]);
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex"],
  );
});
test("automatic paid fallback follows both keys once and waits when all four are unavailable", async (t) => {
  const { s, changes, fail, sent, notes, router } = await setup(t);
  await s.reorder(["one", codexPlan, codexKey, claudeKey]);
  await Promise.all([fail("a", "claude"), fail("a", "claude")]);
  await fail("b", "codex");
  await fail("c", "codex-key");
  await fail("d", "claude-key");
  await router.retry();
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex", "codex-key", "claude-key"],
  );
  assert.deepEqual(sent, ["continue"]);
  assert.equal(notes.at(-1)?.waiting, true);
  await router.changed(codexKey);
  await router.retry();
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex", "codex-key", "claude-key", "codex-key"],
  );
});
test("with every plan full, a chat at the Codex cap waits and goes on by itself after the reset", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { f, prefs, report, router, state, agent, paseo, changes, sent, notes } = await setup(t, false, 100);
  await codexLogin(f.home);
  prefs.apiFallback = false;
  report.windows[0].percent = 100;
  state.route = "codex";
  const error = {
    code: "usageLimitExceeded",
    message:
      "You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.",
  };
  await router.onTurnEnded({ agent: agent(), turnId: "t1", outcome: { kind: "failed", error } }, paseo);
  assert.equal(notes.at(-1)?.waiting, true);
  const later = async (percent: number) => {
    t.mock.timers.tick(4 * 60_000);
    Object.assign(report, { fetchedAt: now() });
    report.windows[0].percent = percent;
    await router.retry();
  };
  await later(100);
  assert.deepEqual([changes, sent], [[], []]);
  await later(0);
  assert.deepEqual([changes, sent], [[], ["continue"]]);
  await later(0);
  assert.equal(sent.length, 1);
});
const job = (id: string, minutes: number) => ({
  id,
  description: "Build the site",
  command: "make " + id,
  startedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
});
test("a new job finishes before its chat moves, and the next provider hears which jobs were stopped", async (t) => {
  const { changes, fail, notes, router, state } = await setup(t);
  state.jobs = [job("new", 1), job("old", 60)];
  await fail("a", "claude");
  await router.retry();
  assert.equal(changes.length, 0);
  assert.deepEqual([notes.at(-1)?.waiting, notes.at(-1)?.jobs], [true, true]);
  state.jobs = [job("old", 61), job("heartbeat:1", 1)];
  await router.retry();
  assert.equal(changes.length, 1);
  assert.equal(changes[0].to, "codex");
  assert.match(changes[0].prompt ?? "", /^continue\n[^]*Build the site `make old`$/);
});
test("Paseo's own watches never hold a chat back", async (t) => {
  const { changes, fail, state } = await setup(t);
  state.jobs = [job("heartbeat:1", 1), job("daemon:change-request-watch:2", 1)];
  await fail("a", "claude");
  assert.deepEqual([changes[0]?.to, changes[0]?.prompt], ["codex", "continue"]);
});
test("a chat with a running job goes on at once with the next Claude account", async (t) => {
  const { s, changes, fail, sent, state } = await setup(t, true);
  await s.reorder(["one", "two", codexPlan, claudeKey, codexKey]);
  state.jobs = [job("new", 1)];
  await fail("a", "claude");
  assert.deepEqual([sent, changes], [["continue"], []]);
});
test("a call that fails only delays a stopped chat, also across a plugin reload", async (t) => {
  const { f, changes, fail, router, state } = await setup(t, false, 100);
  state.broken = true;
  await assert.rejects(fail("a", "claude"));
  assert.deepEqual(
    (await new WaitingTurns(f.store.paths.data).read()).turns.map((turn) => turn.turnId),
    ["a"],
  );
  state.broken = false;
  await router.retry();
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex"],
  );
});
test("a chat still goes on when its note cannot be added, as after a plugin reload", async (t) => {
  const { s, fail, sent, state } = await setup(t, true);
  await s.reorder(["one", "two", codexPlan, claudeKey, codexKey]);
  state.silent = true;
  await fail("a", "claude");
  assert.deepEqual(sent, ["continue"]);
});
test("a turn that Claude started by itself and left no row still moves, unless a newer one started", async (t) => {
  const { changes, fail, router } = await setup(t);
  await fail("lost", "claude", "earlier");
  await router.started("chat", "wake");
  await router.started("chat", "newer");
  await fail("wake", "claude", "earlier");
  assert.equal(changes.length, 0);
  await router.started("chat", "wake-2");
  await fail("wake-2", "claude", "earlier");
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex"],
  );
});
for (const [when, kind] of [
  ["at once", "failed"],
  ["after its answer was due", "failed"],
  ["at once", "canceled"],
] as const) {
  test("a move that took " + when + ", with a first turn that " + kind, async (t) => {
    const { agent, changes, fail, notes, paseo, prefs, router, sent, state } = await setup(t);
    prefs.apiFallback = false;
    const taken = () => {
      state.route = "codex";
      state.rows = ["provider_switch", "user_message", "assistant_message"].map((type) => ({ item: { type } }));
    };
    state.move = () => {
      if (when !== "at once") return "failed";
      taken();
      return "moved";
    };
    await fail("a", "claude");
    taken();
    const outcome = kind === "failed" ? { kind, error: { message: "Could not start" } } : { kind, reason: "stopped" };
    await router.onTurnEnded({ agent: agent(), turnId: null, outcome }, paseo);
    notes.length = 0;
    await router.retry();
    await router.retry();
    assert.deepEqual([changes.length, sent, notes], [1, kind === "failed" ? ["continue"] : [], []]);
  });
}
test("a chat stays saved while Paseo works on its move, and is asked again if that fails", async (t) => {
  const { changes, fail, prefs, router, state } = await setup(t);
  prefs.apiFallback = false;
  const { move } = state;
  state.move = () => {
    state.running = true;
    return "failed";
  };
  await fail("a", "claude");
  await router.retry();
  assert.equal(changes.length, 1);
  state.running = false;
  state.move = move;
  await router.retry();
  assert.deepEqual([changes.length, state.route], [2, "codex"]);
});
test("chats that stop together move one after the other", async (t) => {
  const { s, agent, paseo, prefs, report } = await setup(t);
  const moved: string[] = [];
  let [moving, most] = [0, 0];
  const change = async ({ agentId }: Change): Promise<Result> => {
    most = Math.max(most, ++moving);
    await sleep(100);
    moving--;
    moved.push(agentId);
    return { status: "ok" };
  };
  const router = new Failover(
    s,
    async () => prefs,
    async () => "project",
    { change },
    async () => report,
  );
  const outcome = { kind: "failed" as const, error: { message: "You've hit your session limit" } };
  await Promise.all(
    ["a", "b", "c"].map((id) => router.onTurnEnded({ agent: { ...agent(), id }, turnId: "t1", outcome }, paseo)),
  );
  assert.deepEqual([most, moved.sort()], [1, ["a", "b", "c"]]);
});
test("a plan that cannot be read is tried after the others and before a paid key", async (t) => {
  const { s, changes, fail, report } = await setup(t, true);
  await s.reorder([codexPlan, "one", "two", codexKey, claudeKey]);
  report.fetchedAt = new Date(0).toISOString();
  await fail("a", "claude");
  assert.equal(changes.length, 0);
  await fail("b", "claude");
  assert.deepEqual(
    changes.map((c) => c.to),
    ["codex"],
  );
});
for (const interrupt of ["none", "message", "queue", "archived", "manual", "off"]) {
  test("idle retry on restored plan with " + interrupt, async (t) => {
    const { report, fail, router, state, changes, prefs } = await setup(t);
    prefs.apiFallback = false;
    report.windows[0].percent = 100;
    await fail("a", "claude");
    assert.equal(changes.length, 0);
    report.windows[0].percent = 10;
    if (interrupt === "message") state.turnId = "new";
    if (interrupt === "queue") state.held = true;
    if (interrupt === "archived") state.archived = true;
    if (interrupt === "manual") await router.cancel("chat");
    if (interrupt === "off") prefs.autoContinue = false;
    await Promise.all([router.retry(), router.retry()]);
    assert.equal(changes.length, interrupt === "none" ? 1 : 0);
    // It is forgotten for good, not only put off.
    Object.assign(state, { archived: false, held: false });
    prefs.autoContinue = true;
    await router.retry();
    assert.equal(changes.length, interrupt === "none" ? 1 : 0);
  });
}
