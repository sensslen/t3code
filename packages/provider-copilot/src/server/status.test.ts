import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { Model } from "@microsoft/copilot-sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { GitHubCopilotSettings } from "../settings.ts";
import { type CopilotCliInstall, CopilotCliInstallError } from "./copilotCliInstall.ts";
import { resolveQuotaResetDate, type CopilotSdkClient } from "./copilotSdkClient.ts";
import {
  checkGitHubCopilotProviderStatus,
  gitHubCopilotAuth,
  gitHubCopilotModels,
  gitHubCopilotSlashCommands,
  gitHubCopilotUsageLimits,
  readGitHubCopilotAccount,
} from "./status.ts";

const decodeSettings = Schema.decodeSync(GitHubCopilotSettings);
const INSTALLED_CLI = "/t3/tools/copilot-cli/copilot-runtime";

const model = (overrides: Partial<Model>) =>
  ({ id: "m", name: "M", capabilities: {}, ...overrides }) as Model;

it("lists only usable models, each with its own reasoning levels and advertised Auto tiers", () => {
  const models = gitHubCopilotModels({
    models: [
      model({
        id: "fast",
        name: "Fast",
        supportedReasoningEfforts: ["low", "high"],
        defaultReasoningEffort: "high",
      }),
      model({ id: "auto", name: "Auto" }),
      model({ id: "plain", name: "Plain" }),
      model({ id: "blocked", policy: { state: "disabled", terms: "" } }),
    ],
    auto: {
      defaultTier: "balance",
      tiers: [
        {
          id: "balance",
          displayName: "Standard",
          description: "Balanced routing",
          type: "fusion",
          status: { enabled: true, pickerVisible: true },
        },
        {
          id: "hydrafusion",
          displayName: "High",
          description: "Higher capability",
          type: "fusion",
          status: { enabled: true },
        },
        {
          id: "hidden",
          displayName: "Hidden",
          description: "Not shown in picker",
          type: "fusion",
          status: { enabled: true, pickerVisible: false },
        },
        {
          id: "disabled",
          displayName: "Disabled",
          description: "Unavailable",
          type: "fusion",
          status: { enabled: false, pickerVisible: true },
        },
      ],
    },
  });

  assert.deepEqual(
    models.map((entry) => entry.slug),
    ["fast", "auto", "plain"],
  );
  const [descriptor] = models[0]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(descriptor?.id, "reasoning_effort");
  const [autoTierDescriptor] = models[1]?.capabilities?.optionDescriptors ?? [];
  assert.strictEqual(autoTierDescriptor?.id, "auto_tier");
  assert.deepEqual(
    autoTierDescriptor?.type === "select"
      ? autoTierDescriptor.options.map((option) => ({
          id: option.id,
          label: option.label,
          isDefault: option.isDefault ?? false,
        }))
      : [],
    [
      { id: "balance", label: "Standard", isDefault: true },
      { id: "hydrafusion", label: "High", isDefault: false },
    ],
  );
  assert.deepEqual(models[2]?.capabilities?.optionDescriptors, []);
});

it("maps finite Copilot quota snapshots and skips unlimited entitlements", () => {
  const limits = gitHubCopilotUsageLimits(
    {
      quotaSnapshots: {
        chat: {
          isUnlimitedEntitlement: true,
          entitlementRequests: -1,
          usedRequests: 0,
          usageAllowedWithExhaustedQuota: true,
          remainingPercentage: 100,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
        },
        premium_interactions: {
          isUnlimitedEntitlement: false,
          entitlementRequests: 1000,
          usedRequests: 250,
          usageAllowedWithExhaustedQuota: false,
          remainingPercentage: 75,
          overage: 0,
          overageAllowedWithExhaustedQuota: false,
          resetDate: "2026-12-01T00:00:00.000Z",
        },
      },
    },
    "2026-11-15T12:00:00.000Z",
  );

  assert.deepEqual(limits.windows, [
    {
      id: "premium_interactions",
      kind: "monthly",
      label: "Premium requests",
      usedPercent: 25,
      resetsAt: "2026-12-01T00:00:00.000Z",
      windowDurationMins: 30 * 24 * 60,
    },
  ]);
});

it("recovers account quota reset date when getQuota leaks snapshot timestamp_utc", () => {
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-01T09:53:31.770Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2027-01-01T00:00:00.000Z",
  );
  assert.strictEqual(
    resolveQuotaResetDate({
      entryResetDate: "2026-12-08T00:00:00.000Z",
      snapshotTimestamp: "2026-12-01T09:53:31.770Z",
      accountResetDate: "2027-01-01T00:00:00.000Z",
      nowMs: Date.parse("2026-12-01T09:57:00.000Z"),
    }),
    "2026-12-08T00:00:00.000Z",
  );
});

it("keeps one /compact, since T3 runs compaction itself", () => {
  const commands = gitHubCopilotSlashCommands([
    { name: "compact", description: "Copilot's" },
    { name: "usage", description: "Show usage" },
  ]);

  assert.deepEqual(
    commands.map((command) => command.name),
    ["compact", "usage"],
  );
});

it("reports the signed-in account", () => {
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: true, login: "octocat" }), {
    status: "authenticated",
    label: "octocat",
  });
  assert.deepEqual(gitHubCopilotAuth({ isAuthenticated: false }), { status: "unauthenticated" });
});

const probeClient = (overrides: Partial<CopilotSdkClient>) =>
  ({
    start: async () => undefined,
    version: async () => "1.0.121",
    authStatus: async () => ({ isAuthenticated: false }),
    stop: async () => undefined,
    forceStop: async () => undefined,
    ...overrides,
  }) as CopilotSdkClient;

it.effect("force stops a CLI that never finishes its handshake", () =>
  Effect.gen(function* () {
    let forced = false;
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        start: () => new Promise(() => undefined),
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* TestClock.adjust("30 seconds");

    assert.isTrue(Option.isNone(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

it.effect("force stops a CLI that will not shut down", () =>
  Effect.gen(function* () {
    let forced = false;
    const stopping = yield* Deferred.make<void>();
    const probe = yield* readGitHubCopilotAccount(
      probeClient({
        stop: () => {
          Deferred.doneUnsafe(stopping, Exit.void);
          return new Promise(() => undefined);
        },
        forceStop: async () => {
          forced = true;
        },
      }),
    ).pipe(Effect.forkChild);

    yield* Deferred.await(stopping);
    yield* TestClock.adjust("2 seconds");

    assert.isTrue(Option.isSome(yield* Fiber.join(probe)));
    assert.isTrue(forced);
  }),
);

it.effect("reports the installed CLI's own version, or why there is no CLI to run", () =>
  Effect.gen(function* () {
    const commands: Array<string> = [];
    const check = (
      binaryPath: string,
      installCli: CopilotCliInstall = Effect.succeed(INSTALLED_CLI),
    ) =>
      checkGitHubCopilotProviderStatus(
        decodeSettings({ enabled: true, binaryPath }),
        {},
        installCli,
        ({ command }) => {
          commands.push(command);
          return probeClient({
            authStatus: async () => ({ isAuthenticated: true, login: "octocat" }),
            listModels: async () => ({ models: [model({ id: "m" })] }),
            serverCommands: async () => [],
            getQuota: async () => ({ quotaSnapshots: {} }),
          });
        },
      );

    const installed = yield* check("");
    const missing = yield* check("no-such-copilot-cli");
    const offline = yield* check(
      "",
      Effect.fail(new CopilotCliInstallError({ detail: "Could not download the package." })),
    );

    assert.deepEqual(commands, [INSTALLED_CLI]);
    assert.strictEqual(installed.status, "ready");
    assert.strictEqual(installed.version, "1.0.121");
    assert.strictEqual(missing.status, "error");
    assert.include(missing.message, "no-such-copilot-cli");
    assert.strictEqual(offline.installed, false);
    assert.strictEqual(
      offline.message,
      "Could not install the GitHub Copilot CLI: Could not download the package.",
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("blames the CLI's startup only when it did not start", () =>
  Effect.gen(function* () {
    const check = (client: Partial<CopilotSdkClient>, binaryPath = "") =>
      checkGitHubCopilotProviderStatus(
        decodeSettings({ enabled: true, binaryPath }),
        {},
        Effect.succeed(INSTALLED_CLI),
        () => probeClient(client),
      );

    const notStarted = yield* check({
      start: async () => {
        throw new Error("spawn EACCES");
      },
    });
    // regression: an incompatible Binary path was reported as an account-read failure
    const overrideNotStarted = yield* check(
      {
        start: async () => {
          throw new Error("protocol version mismatch: expected 4");
        },
      },
      process.execPath,
    );
    const started = yield* check({
      authStatus: async () => ({ isAuthenticated: true }),
      listModels: async () => {
        throw new Error("GitHub is unavailable");
      },
      serverCommands: async () => [],
      getQuota: async () => ({ quotaSnapshots: {} }),
    });

    assert.strictEqual(
      notStarted.message,
      "Could not start the GitHub Copilot CLI that T3 Code installed.",
    );
    assert.include(overrideNotStarted.message, "clear Binary path to use the CLI T3 Code installs");
    assert.strictEqual(started.message, "Could not read your GitHub Copilot account from the CLI.");
  }).pipe(Effect.provide(NodeServices.layer)),
);
