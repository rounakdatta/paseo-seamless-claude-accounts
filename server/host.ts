import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import type { CodexUsage } from "../shared/contracts.ts";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { Provider } from "../shared/routes.ts";
import { subscription } from "./profiles.ts";
import type { StorePaths } from "./store.ts";

// Only depend on the host protocol in a shipped plugin. The contract test
// checks these operations against the installed SDK during development.
export interface HostClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getLastServerInfoMessage(): { serverId: string } | null;
  switchAgentProvider(
    id: string,
    input: Choice & { provider: Provider; text: string; messageId: string },
  ): Promise<{ deliveryStatus?: "queued"; agent?: { provider: string } }>;
  withdrawAgentQueueItem(id: string, messageId: string): Promise<{ withdrawn: boolean }>;
  listUsageReports(options?: { reportIds: string[]; forceRefresh: boolean }): Promise<{ reports: UsageReportEntry[] }>;
}

// The 0.21 plugin facade lacks switchAgentProvider and per-report usage timestamps.
// Use the daemon's own installed SDK and local transport. Never accept an address,
// credentials or a provider command from an RPC caller.
export function localTarget(listen: string) {
  const port = /^(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::1?\]):(\d{1,5})$/.exec(listen)?.[1];
  if (!port || Number(port) > 65535 || Number(port) === 0) throw new Error("Paseo requires a local TCP listener.");
  return (listen.startsWith("[") ? "[::1]:" : "127.0.0.1:") + port;
}

// Paseo 0.22 takes local owners on a private socket, named in paseo.pid. It ignores the
// credential file that 0.21 reads over TCP.
export function localConnection(pid: { listen: string; ownerEndpoint?: string }, credential: () => Promise<string>) {
  return pid.ownerEndpoint
    ? { address: pid.ownerEndpoint, auth: {} }
    : { address: localTarget(pid.listen), auth: { localCredential: credential } };
}

export async function withHost<T>(run: (client: HostClient) => Promise<T>): Promise<T> {
  const root = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const pid = JSON.parse(await readFile(join(root, "paseo.pid"), "utf8")) as {
    listen: string;
    serverId: string;
    ownerEndpoint?: string;
  };
  if (!pid.serverId) throw new Error("Missing Paseo server ID.");
  const sdk = createRequire(process.argv[1])("@getpaseo/client/node/lean") as {
    createLeanHostClient(
      address: string,
      options: {
        clientId: string;
        clientType: "cli";
        reconnect: { enabled: false };
        localCredential?: () => Promise<string>;
      },
    ): HostClient;
  };
  const { address, auth } = localConnection(pid, async () =>
    (await readFile(join(root, "local-credential"), "utf8")).trim(),
  );
  const client = sdk.createLeanHostClient(address, {
    clientId: "seamless-" + randomUUID(),
    clientType: "cli",
    reconnect: { enabled: false },
    ...auth,
  });
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== pid.serverId) throw new Error("Paseo host changed.");
    return await run(client);
  } finally {
    await client.close();
  }
}

// A timer after a plugin reload has no live hook context. Reconnect to this
// daemon only while a previously stopped turn needs checking.
export function withPaseo(run: (paseo: PluginHandlerContext["paseo"]) => Promise<void>) {
  return withHost(async (client) => {
    const sdk = createRequire(process.argv[1])("@getpaseo/client") as {
      createPaseoApi(client: HostClient): PluginHandlerContext["paseo"];
    };
    await run(sdk.createPaseoApi(client));
  });
}

export interface ModelChoice {
  model?: string;
  thinkingOptionId?: string;
}

type Choice = ModelChoice & { modeId?: string };

export async function moveChat(agentId: string, provider: Provider, text: string, choice: Choice) {
  return withHost(async (client) => {
    const messageId = randomUUID();
    const result = await client.switchAgentProvider(agentId, { provider, text, messageId, ...choice });
    if (result.deliveryStatus === "queued") {
      // Another send won the race. Cancel just our own queued request. If it is
      // already dispatching, keep its billing selection and never send it again.
      const canceled = await client.withdrawAgentQueueItem(agentId, messageId).catch(() => null);
      if (!canceled?.withdrawn) return "queued" as const;
    }
    if (result.agent?.provider !== provider) throw new Error("Switch not confirmed.");
    return "ok" as const;
  });
}

export function codexReading(reports: UsageReportEntry[]): CodexUsage | null {
  const matches = reports.filter((r) => r.sourceId === "codex");
  if (matches.length !== 1) throw new Error("No single Codex report."); // never present another store's account as the CLI login
  const { report, fetchedAt, successfulAt } = matches[0];
  // Null means that the login does not work. A read that failed passes by itself.
  if (report.status === "unavailable") return null;
  if (report.status !== "available") throw new Error("Codex usage could not be read.");
  return {
    fetchedAt: successfulAt ?? fetchedAt,
    plan: report.planLabel ?? null,
    windows: report.windows.flatMap((w) =>
      w.usedPct == null
        ? []
        : [{ id: w.id, label: w.label, percent: w.usedPct, resetsAt: w.resetsAt ?? null, summary: w.summary === true }],
    ),
    balances: (report.balances ?? []).map((b) => ({
      id: b.id,
      label: b.label,
      unit: b.unit,
      used: b.used ?? null,
      remaining: b.remaining ?? null,
      limit: b.limit ?? null,
    })),
  };
}

// Paseo names a report after its account. The full list waits for every provider, and Paseo starts
// some of their programs to look for logins, which can take 20 seconds. So ask for it only while
// Paseo does not know this login yet.
export async function codexReports(
  client: Pick<HostClient, "listUsageReports">,
  account: string | undefined,
  forceRefresh: boolean,
) {
  const ask = async (reportIds: string[]) => (await client.listUsageReports({ reportIds, forceRefresh })).reports;
  const own = await ask(["codex:" + account]);
  if (own.length) return own;
  const { reports } = await client.listUsageReports();
  const ids = reports.filter((r) => r.sourceId === "codex").map((r) => r.id);
  return forceRefresh && ids.length ? ask(ids) : reports;
}

export type CodexReader = (force: boolean) => Promise<CodexUsage | null>;
export async function readCodex(paths: StorePaths, force: boolean) {
  const account = await subscription(paths.codex).then(
    (raw) => JSON.parse(raw).tokens.account_id,
    () => undefined,
  );
  return withHost(async (client) => codexReading(await codexReports(client, account, force)));
}

// Chats tend to stop together, and a report can take half a minute. Whoever asks while one is on
// its way gets that one.
export function shared(read: CodexReader): CodexReader {
  let reading: ReturnType<CodexReader> | undefined;
  return (force) => {
    reading ??= read(force).finally(() => {
      reading = undefined;
    });
    return reading;
  };
}
