import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import contribute from "../index.server.ts";
import { cacheFile } from "../server/service.ts";
import { preferences } from "../shared/contracts.ts";
import { priorityKey } from "../shared/routes.ts";
import { accountBlock, addProfile, codexLogin, fixture, setLive } from "./helpers.ts";

// Runs the plugin's real create hook, with no Paseo host to answer its usage question.
test("a new chat keeps the provider and mode picked for it, and never-ask when it has to move", async (t) => {
  const f = await fixture();
  const email = "first@example.test";
  await addProfile(f.home, "one", { email });
  await setLive(f.home, { email });
  await codexLogin(f.home);
  Object.assign(process.env, {
    HOME: f.home,
    PASEO_HOME: join(f.home, ".paseo"),
    SEAMLESS_CLAUDE_BINARY: process.execPath,
  });
  const { accountUuid, organizationUuid } = accountBlock(email);
  const reading = { fiveHour: { percent: 10, resetsAt: null }, week: { percent: 20, resetsAt: null }, models: [] };
  await mkdir(dirname(cacheFile(f.home)), { recursive: true });
  await writeFile(
    cacheFile(f.home),
    JSON.stringify({ [`${accountUuid}/${organizationUuid}`]: { ...reading, fetchedAt: new Date().toISOString() } }),
  );
  globalThis.fetch = async (url) =>
    String(url).endsWith("/profile")
      ? Response.json({ account: { uuid: accountUuid, email }, organization: { uuid: organizationUuid } })
      : new Response("{}", { status: 503 });
  const values = preferences.schema.parse({ crossProvider: true });
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<any>>();
  const stop = contribute({
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe: () => () => undefined }),
    handle: () => undefined,
    addHook: (name: string, run: never) => hooks.set(name, run),
  } as never) as () => void;
  t.after(async () => {
    stop();
    await f.cleanup();
  });
  const paseo = {
    projects: { list: async () => ({ projects: [{ projectId: "project" }] }) },
    workspaces: {
      list: async () => ({ entries: [{ id: "ws", projectId: "project" }], pageInfo: { hasMore: false } }),
    },
  };
  const create = async (config: Record<string, unknown>) => {
    const request = { config, metadata: { [priorityKey]: true, unrelated: 42 }, workspaceId: "ws" };
    const next = await hooks.get("agent.create.before")!({ request }, { paseo });
    assert.deepEqual(next.metadata, { unrelated: 42 });
    return next.config;
  };
  const cwd = "/work";
  const codex = { provider: "codex", cwd, modeId: "full-access", model: "gpt", thinkingOptionId: "max" };
  const claude = { provider: "claude", cwd, modeId: "bypassPermissions", model: "opus", thinkingOptionId: "max" };
  assert.deepEqual(await create(codex), codex);
  assert.deepEqual(await create(claude), claude);

  // Without a Codex login the order takes over.
  await rm(join(f.home, ".codex"), { recursive: true });
  assert.deepEqual(await create(codex), { provider: "claude", cwd, modeId: "bypassPermissions" });
  assert.deepEqual(await create({ ...codex, modeId: "auto" }), { provider: "claude", cwd });
});
