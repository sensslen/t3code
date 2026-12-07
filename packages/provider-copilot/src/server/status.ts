import {
  type ModelCapabilities,
  ProviderDriverKind,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  buildSelectOptionDescriptor,
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  type ProviderProbeResult,
  providerModelsFromSettings,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { GitHubCopilotSettings } from "../settings.ts";
import type { CopilotCliInstall } from "./copilotCliInstall.ts";
import {
  isWindowsShim,
  makeCopilotSdkClient,
  resolveCopilotCli,
  type CopilotSdkClient,
  type CopilotSdkCommand,
  type CopilotSdkModelCatalog,
  type CopilotSdkQuotaResult,
} from "./copilotSdkClient.ts";
import { isCopilotAutoModel, visibleCopilotAutoTiers } from "./copilotSdkEvents.ts";

class GitHubCopilotProbeError extends Schema.TaggedError<GitHubCopilotProbeError>()(
  "GitHubCopilotProbeError",
  { cause: Schema.Defect() },
) {}

const DRIVER_KIND = ProviderDriverKind.make("githubCopilot");
const PRESENTATION = { displayName: "GitHub Copilot" } as const;
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({ optionDescriptors: [] });
const BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  { slug: "auto", name: "Auto", isCustom: false, capabilities: EMPTY_CAPABILITIES },
];
const LOGIN_HINT = "Run `gh auth login`, or `copilot login` if you have the Copilot CLI.";

/** Only the models this account can use, each with its own reasoning levels. */
const REASONING_LABELS: ReadonlyMap<string, string> = new Map([
  ["none", "None"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["max", "Max"],
]);

const QUOTA_LABELS: ReadonlyMap<string, string> = new Map([
  ["premium_interactions", "Premium requests"],
  ["chat", "Chat"],
  ["completions", "Completions"],
]);

function quotaLabel(key: string): string {
  return (
    QUOTA_LABELS.get(key) ??
    key
      .split("_")
      .filter((part) => part.length > 0)
      .map((part, index) => (index === 0 ? `${part[0]!.toUpperCase()}${part.slice(1)}` : part))
      .join(" ")
  );
}

function monthlyWindowDurationMins(resetsAt: DateTime.Utc): number | undefined {
  const start = DateTime.subtract(resetsAt, { months: 1 });
  const mins = Math.round(Duration.toMillis(DateTime.distance(start, resetsAt)) / 60_000);
  return mins > 0 ? mins : undefined;
}

export function gitHubCopilotUsageLimits(
  quota: CopilotSdkQuotaResult,
  checkedAt: string,
): ServerProviderUsageLimits {
  const windows: Array<ServerProviderUsageWindow> = [];
  for (const [id, entry] of Object.entries(quota.quotaSnapshots)) {
    if (entry === undefined || entry.isUnlimitedEntitlement) continue;
    const resetDate =
      entry.resetDate === undefined ? Option.none() : DateTime.make(entry.resetDate);
    const resetsAt = Option.isSome(resetDate) ? DateTime.formatIso(resetDate.value) : undefined;
    const windowDurationMins = Option.isSome(resetDate)
      ? monthlyWindowDurationMins(resetDate.value)
      : undefined;
    windows.push({
      id,
      kind: "monthly",
      label: quotaLabel(id),
      usedPercent: clampPercent(Math.round((100 - entry.remainingPercentage) * 100) / 100),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    });
  }
  return makeUsageLimits({ checkedAt, windows });
}

export function gitHubCopilotModels(
  catalog: CopilotSdkModelCatalog,
): ReadonlyArray<ServerProviderModel> {
  const autoTiers = visibleCopilotAutoTiers(catalog.auto);
  const autoTierDescriptor =
    autoTiers.length === 0
      ? undefined
      : buildSelectOptionDescriptor({
          id: "auto_tier",
          label: "Tier",
          options: autoTiers.map((tier) => ({
            value: tier.id,
            label: tier.displayName,
            description: tier.description,
            isDefault: tier.id === catalog.auto?.defaultTier,
          })),
        });
  return catalog.models.flatMap((model) => {
    if (model.policy !== undefined && model.policy.state !== "enabled") return [];
    const efforts = model.supportedReasoningEfforts ?? [];
    const optionDescriptors = [
      ...(efforts.length === 0
        ? []
        : [
            buildSelectOptionDescriptor({
              id: "reasoning_effort",
              label: "Reasoning",
              options: efforts.map((effort) => ({
                value: effort,
                label: REASONING_LABELS.get(effort) ?? effort,
                isDefault: effort === model.defaultReasoningEffort,
              })),
            }),
          ]),
      ...(isCopilotAutoModel(model.id) && autoTierDescriptor !== undefined
        ? [autoTierDescriptor]
        : []),
    ];
    return [
      {
        slug: model.id,
        name: model.name,
        isCustom: false,
        capabilities:
          optionDescriptors.length === 0
            ? EMPTY_CAPABILITIES
            : createModelCapabilities({ optionDescriptors }),
      },
    ];
  });
}

export function gitHubCopilotSlashCommands(
  commands: ReadonlyArray<CopilotSdkCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  return [
    COMPACT_SLASH_COMMAND,
    ...commands
      .filter((command) => command.name !== COMPACT_SLASH_COMMAND.name)
      .map((command) => ({
        name: command.name,
        description: command.description,
        ...(command.input === undefined ? {} : { input: { hint: command.input.hint } }),
      })),
  ];
}

const snapshot = (
  settings: GitHubCopilotSettings,
  checkedAt: string,
  probe: ProviderProbeResult,
  listed: ReadonlyArray<ServerProviderModel> = BUILT_IN_MODELS,
  slashCommands: ReadonlyArray<ServerProviderSlashCommand> = [COMPACT_SLASH_COMMAND],
) =>
  buildServerProvider({
    driver: DRIVER_KIND,
    presentation: PRESENTATION,
    enabled: settings.enabled,
    checkedAt,
    models: providerModelsFromSettings(listed, settings.customModels, EMPTY_CAPABILITIES),
    slashCommands,
    probe,
  });

export const buildInitialGitHubCopilotProviderSnapshot = Effect.fn(
  "GitHubCopilotProvider.buildInitialSnapshot",
)(function* (settings: GitHubCopilotSettings): Effect.fn.Return<ServerProviderDraft> {
  const now = yield* DateTime.now;
  return snapshot(settings, DateTime.formatIso(now), {
    installed: settings.enabled,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
    message: settings.enabled
      ? "Checking GitHub Copilot CLI availability..."
      : "GitHub Copilot is disabled in T3 Code settings.",
  });
});

const CLIENT_STOP_TIMEOUT_MS = 2_000;
// A first start took 9.7s on a fresh Windows machine, against 0.9s once warm.
const ACCOUNT_PROBE_TIMEOUT_MS = 30_000;

const withCopilotSdkProbe = <A>(
  client: CopilotSdkClient,
  run: (client: CopilotSdkClient) => Promise<A>,
) => {
  const probe = <B>(action: () => Promise<B>) =>
    Effect.tryPromise({
      try: action,
      catch: (cause) => new GitHubCopilotProbeError({ cause }),
    });
  const forceStop = probe(() => client.forceStop()).pipe(Effect.ignore);
  const stop = probe(() => client.stop()).pipe(
    Effect.timeoutOption(CLIENT_STOP_TIMEOUT_MS),
    Effect.flatMap(Option.match({ onNone: () => forceStop, onSome: () => Effect.void })),
    Effect.ignore,
    Effect.interruptible,
  );
  // A CLI that never finishes its handshake leaves `start` pending, and only `forceStop` ends it.
  return probe(() => run(client)).pipe(
    Effect.timeoutOption(ACCOUNT_PROBE_TIMEOUT_MS),
    Effect.onExit((exit) => (Exit.isSuccess(exit) && Option.isSome(exit.value) ? stop : forceStop)),
  );
};

class CopilotCliStartError extends Schema.TaggedError<CopilotCliStartError>()(
  "CopilotCliStartError",
  { cause: Schema.Defect() },
) {}

const isCopilotCliStartError = Schema.is(CopilotCliStartError);

/** Reads everything without opening a session, so a status check leaves no Copilot history. */
export const readGitHubCopilotAccount = (client: CopilotSdkClient) =>
  withCopilotSdkProbe(client, async (sdk) => {
    await sdk.start().catch((cause: unknown) => {
      throw new CopilotCliStartError({ cause });
    });
    const [auth, version] = await Promise.all([sdk.authStatus(), sdk.version().catch(() => null)]);
    if (!auth.isAuthenticated) {
      return {
        auth,
        version,
        models: { models: [] } as CopilotSdkModelCatalog,
        commands: [],
        quota: undefined,
      };
    }
    const [models, commands, quota] = await Promise.all([
      sdk.listModels(),
      sdk.serverCommands(),
      sdk.getQuota().catch(() => undefined),
    ]);
    return { auth, version, models, commands, quota };
  });

export const readGitHubCopilotQuota = (client: CopilotSdkClient) =>
  withCopilotSdkProbe(client, async (sdk) => {
    await sdk.start();
    const auth = await sdk.authStatus();
    if (!auth.isAuthenticated) return { auth, quota: undefined };
    return { auth, quota: await sdk.getQuota() };
  });

export function gitHubCopilotAuth(input: {
  readonly isAuthenticated: boolean;
  readonly login?: string;
}): ServerProviderAuth {
  return input.isAuthenticated
    ? { status: "authenticated", ...(input.login === undefined ? {} : { label: input.login }) }
    : { status: "unauthenticated" };
}

export const checkGitHubCopilotProviderStatus = Effect.fn("checkGitHubCopilotProviderStatus")(
  function* (
    settings: GitHubCopilotSettings,
    environment: NodeJS.ProcessEnv,
    installCli: CopilotCliInstall,
    makeClient: typeof makeCopilotSdkClient = makeCopilotSdkClient,
  ): Effect.fn.Return<ServerProviderDraft, never, FileSystem.FileSystem | Path.Path> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!settings.enabled) {
      return snapshot(settings, checkedAt, {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: "GitHub Copilot is disabled in T3 Code settings.",
      });
    }

    const launch = yield* resolveCopilotCli(settings.binaryPath, environment, installCli).pipe(
      Effect.result,
    );
    if (Result.isFailure(launch)) {
      return snapshot(settings, checkedAt, {
        installed: false,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: launch.failure.message,
      });
    }
    const command = launch.success;
    const account = yield* readGitHubCopilotAccount(
      makeClient({ command, args: [], env: environment }),
    ).pipe(Effect.result);
    if (Result.isFailure(account) || Option.isNone(account.success)) {
      const notStarted = Result.isFailure(account) && isCopilotCliStartError(account.failure.cause);
      return snapshot(settings, checkedAt, {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message:
          notStarted && settings.binaryPath === ""
            ? "Could not start the GitHub Copilot CLI that T3 Code installed."
            : // The SDK cannot spawn a shim, so one with no copilot.exe found behind it fails here.
              notStarted && isWindowsShim(command)
              ? `Could not find copilot.exe behind ${command}. Set Binary path in the provider settings to copilot.exe.`
              : notStarted
                ? `Could not start the GitHub Copilot CLI in Binary path (${command}). If it speaks a different protocol than T3 Code, clear Binary path to use the CLI T3 Code installs.`
                : "Could not read your GitHub Copilot account from the CLI.",
      });
    }
    const { auth, version, models, commands, quota } = account.success.value;
    if (!auth.isAuthenticated) {
      return snapshot(settings, checkedAt, {
        installed: true,
        version,
        status: "error",
        auth: gitHubCopilotAuth(auth),
        message: `GitHub Copilot is not signed in. ${LOGIN_HINT}`,
      });
    }
    const listed = gitHubCopilotModels(models);
    const usageLimits =
      quota === undefined
        ? makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" })
        : gitHubCopilotUsageLimits(quota, checkedAt);
    return snapshot(
      settings,
      checkedAt,
      {
        installed: true,
        version,
        status: "ready",
        auth: gitHubCopilotAuth(auth),
        usageLimits,
      },
      listed.length === 0 ? BUILT_IN_MODELS : listed,
      gitHubCopilotSlashCommands(commands),
    );
  },
);

export const checkGitHubCopilotUsageLimits = Effect.fn("checkGitHubCopilotUsageLimits")(function* (
  settings: GitHubCopilotSettings,
  environment: NodeJS.ProcessEnv,
  installCli: CopilotCliInstall,
  makeClient: typeof makeCopilotSdkClient = makeCopilotSdkClient,
): Effect.fn.Return<ServerProviderUsageLimits, never, FileSystem.FileSystem | Path.Path> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const launch = yield* resolveCopilotCli(settings.binaryPath, environment, installCli).pipe(
    Effect.result,
  );
  if (Result.isFailure(launch)) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  const result = yield* readGitHubCopilotQuota(
    makeClient({ command: launch.success, args: [], env: environment }),
  ).pipe(Effect.result);
  if (Result.isFailure(result) || Option.isNone(result.success)) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  const { auth, quota } = result.success.value;
  if (!auth.isAuthenticated || quota === undefined) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed" });
  }
  return gitHubCopilotUsageLimits(quota, checkedAt);
});
