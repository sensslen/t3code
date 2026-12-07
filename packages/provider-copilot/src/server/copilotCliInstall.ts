import { sha512 } from "@noble/hashes/sha2";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

/** The SDK version whose CLI T3 Code downloads; it must match `@microsoft/copilot-sdk`. */
export const COPILOT_CLI_PACKAGE_VERSION = "2.0.8";

// npm `dist.integrity` of each `@microsoft/copilot-sdk-<platform>` package at the version above.
const PACKAGE_INTEGRITY = {
  "darwin-arm64":
    "sha512-+F1XOGPKUPbGQDVgel9Dx1vzHMC3Y5g4XPv/qLM0Xb+WJcNTeoC/LnCvzkE26Bd2jDQwyP9LTkqFx+sXlJqEIQ==",
  "darwin-x64":
    "sha512-NaMdpPTEikOJ2dLnuudqyyO+ebcMztFbHRHSvhgUOfed96IF1JZXeHFSPr1QOa2FZ3eGQHAKABKy5bka5CrDlw==",
  "linux-arm64":
    "sha512-EN5dGfNfCu2nmPyAD4Paip1F5+xLUCdv9EKqab5AL09/nnMQdhtfc5zrf0VbikCpjsO8dMjpH7MuhilWdNpTdg==",
  "linux-x64":
    "sha512-3U1x8GtDAPhioLD5EXYI2MMaC7uPB1mmlfU2MMpb9N7NqhqZkEV6a4aGFBF+yvT1oDOq8PrhfKhCAmPI+dux/g==",
  "linuxmusl-arm64":
    "sha512-WHHmr1z1BXOPvgx0uUs08JYZOtiFO9HoYh7+5C/BMqSMYnUIi6H8QEfyE6tVJDROU2tWzu9MM+7WpP8t5FbmAA==",
  "linuxmusl-x64":
    "sha512-HhYd53/ETKWpB0imQx9exMKCKesLhA6ESvOlEIr6UFkVrqjkA1Wh3KD5PH7T9X85s/u8WQ+tOz3wIyFXX5+MEQ==",
  "win32-arm64":
    "sha512-7JUEpuWVQFs3Dfb9YxktxJJD8vEwybBKc3Qts+DxpBO26K8EUGJz0hxm3A+HTJ6UygadjUOVTN2dBJWM4TEJWw==",
  "win32-x64":
    "sha512-C9m/YBG3CqY+zB1CgtsXTJcQdY53V2yAzrxWWe2Pn2RbYqZZPCbQ3QD1tHa6s5P52sURUHGXO7YOR7XYfDWMsg==",
} as const;

export type CopilotCliPlatform = keyof typeof PACKAGE_INTEGRITY;

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_LISTING_BYTES = 4 * 1024 * 1024;
const DOWNLOAD_TIMEOUT = "20 minutes";
// A download can take minutes, so another process waits that long before taking over its lock.
const LOCK_STALE_MS = 25 * 60 * 1_000;
const LOCK_RETRY_DELAY = "500 millis";

export class CopilotCliInstallError extends Schema.TaggedError<CopilotCliInstallError>()(
  "CopilotCliInstallError",
  { detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Could not install the GitHub Copilot CLI: ${this.detail}`;
  }
}

const isCopilotCliInstallError = Schema.is(CopilotCliInstallError);

/** The platform package the SDK would load on this machine, or undefined where it ships none. */
export function copilotCliPlatform(
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): CopilotCliPlatform | undefined {
  if (arch !== "x64" && arch !== "arm64") return undefined;
  if (platform === "linux") return `${musl ? "linuxmusl" : "linux"}-${arch}`;
  if (platform === "darwin" || platform === "win32") return `${platform}-${arch}`;
  return undefined;
}

export interface CopilotCliPackage {
  readonly platform: CopilotCliPlatform;
  readonly url: string;
  /** Subresource-integrity string, as npm publishes it. */
  readonly integrity: string;
}

export function copilotCliPackage(platform: CopilotCliPlatform): CopilotCliPackage {
  const name = `copilot-sdk-${platform}`;
  return {
    platform,
    url: `https://registry.npmjs.org/@microsoft/${name}/-/${name}-${COPILOT_CLI_PACKAGE_VERSION}.tgz`,
    integrity: PACKAGE_INTEGRITY[platform],
  };
}

// npm tarballs hold everything under `package/`; anything else could write outside the install.
function isSafeEntry(entry: string): boolean {
  const segments = entry.replaceAll("\\", "/").split("/");
  return (
    (segments[0] === "package" || (segments[0] === "." && segments[1] === "package")) &&
    !segments.some((segment) => segment === "..") &&
    !/^[a-zA-Z]:/u.test(entry)
  );
}

const stagingPrefix = (pkg: CopilotCliPackage) =>
  `.${COPILOT_CLI_PACKAGE_VERSION}-${pkg.platform}-`;

export interface CopilotCliInstallerInput {
  /** The directory that holds one subdirectory per installed CLI. */
  readonly installDir: string;
  readonly package?: CopilotCliPackage;
  readonly environment: NodeJS.ProcessEnv;
}

/**
 * Downloads the Copilot CLI that matches the SDK into its own directory once, and returns the
 * executable the SDK launches. Installers ship without it, since it is hundreds of files.
 */
export const makeCopilotCliInstaller = Effect.fnUntraced(function* (
  input: CopilotCliInstallerInput,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const random = yield* SecureRandom.SecureRandom;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const platform =
    input.package?.platform ??
    copilotCliPlatform(hostPlatform, hostArch, (yield* HostProcess.LinuxLibc) === "musl");
  const target =
    input.package ?? (platform === undefined ? undefined : copilotCliPackage(platform));
  const tar = cliArchiveTarCommand(hostPlatform, input.environment);

  const fail = (detail: string) => (cause: unknown) =>
    isCopilotCliInstallError(cause) ? cause : new CopilotCliInstallError({ detail, cause });

  const runTar = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const child = yield* spawner.spawn(ChildProcess.make(tar, args)).pipe(
      Effect.mapError(
        (cause) =>
          new CopilotCliInstallError({
            detail: `Could not run ${tar} to unpack the download. Install tar, then restart T3 Code.`,
            cause,
          }),
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: MAX_LISTING_BYTES }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 64 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (Number(exitCode) !== 0) {
      return yield* new CopilotCliInstallError({
        detail: `tar exited with code ${Number(exitCode)}: ${stderr.text.trim()}`,
      });
    }
    // A cut-off listing could hide an unsafe entry.
    if (stdout.truncated) {
      return yield* new CopilotCliInstallError({ detail: "The download lists too many files." });
    }
    return stdout.text;
  }, Effect.scoped);

  // The token tells this process's lock apart from one another process took over meanwhile.
  const acquireLock = Effect.fnUntraced(function* (lockPath: string, token: string) {
    while (true) {
      const acquired = yield* fileSystem.writeFileString(lockPath, token, { flag: "wx" }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
      );
      if (acquired) return;
      const now = yield* Clock.currentTimeMillis;
      const mtime = Option.flatMap(
        yield* fileSystem.stat(lockPath).pipe(Effect.option),
        (info) => info.mtime,
      );
      if (Option.isSome(mtime) && now - mtime.value.getTime() > LOCK_STALE_MS) {
        yield* releaseLock(
          lockPath,
          yield* fileSystem.readFileString(lockPath).pipe(Effect.option),
        );
        continue;
      }
      yield* Effect.sleep(LOCK_RETRY_DELAY);
    }
  });

  const releaseLock = (lockPath: string, token: Option.Option<string>) =>
    fileSystem.readFileString(lockPath).pipe(
      Effect.flatMap((current) =>
        Option.contains(token, current)
          ? fileSystem.remove(lockPath, { force: true })
          : Effect.void,
      ),
      Effect.ignore,
    );

  const download = Effect.fnUntraced(function* (
    pkg: CopilotCliPackage,
    installRoot: string,
    executable: string,
  ) {
    const temporaryRoot = yield* fileSystem.makeTempDirectoryScoped({
      directory: input.installDir,
      prefix: stagingPrefix(pkg),
    });
    const archivePath = path.join(temporaryRoot, "package.tgz");
    const response = yield* httpClient
      .execute(HttpClientRequest.get(pkg.url))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.mapError(fail(`Could not download ${pkg.url}.`)),
      );
    // Stream the hash, since a whole-buffer digest would hold the archive in memory.
    const hash = sha512.create();
    let bytes = 0;
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        bytes += chunk.byteLength;
        if (bytes > MAX_ARCHIVE_BYTES) {
          return Effect.fail(
            new CopilotCliInstallError({ detail: `${pkg.url} is larger than expected.` }),
          );
        }
        hash.update(chunk);
        return Effect.void;
      }),
      Stream.run(fileSystem.sink(archivePath)),
      Effect.mapError(fail(`Could not download ${pkg.url}.`)),
    );
    if (`sha512-${Base64.encode(hash.digest())}` !== pkg.integrity) {
      return yield* new CopilotCliInstallError({
        detail: `${pkg.url} does not match its published checksum.`,
      });
    }

    const entries = (yield* runTar(["-tzf", archivePath]))
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    // Verbose lines start with the entry type; a link could point outside the install.
    const types = (yield* runTar(["-tvzf", archivePath]))
      .split(/\r?\n/u)
      .filter((line) => line.trim().length > 0)
      .map((line) => line.trimStart()[0]);
    if (!entries.every(isSafeEntry) || types.length !== entries.length) {
      return yield* new CopilotCliInstallError({
        detail: `${pkg.url} contains a file outside its package.`,
      });
    }
    if (!types.every((type) => type === "-" || type === "d")) {
      return yield* new CopilotCliInstallError({
        detail: `${pkg.url} contains a link or special file.`,
      });
    }
    const extractionRoot = path.join(temporaryRoot, "extracted");
    yield* fileSystem.makeDirectory(extractionRoot);
    yield* runTar(["-xzf", archivePath, "-C", extractionRoot]);
    const staged = path.join(extractionRoot, "package");
    const relativeExecutable = path.relative(installRoot, executable);
    const stagedExecutable = path.join(staged, relativeExecutable);
    const info = yield* fileSystem
      .stat(stagedExecutable)
      .pipe(Effect.mapError(fail(`${pkg.url} has no ${relativeExecutable}.`)));
    if (info.type !== "File") {
      return yield* new CopilotCliInstallError({
        detail: `${relativeExecutable} in ${pkg.url} is not a file.`,
      });
    }
    // Never replace a complete install: a process that took over a stale lock may have published one.
    if (yield* fileSystem.exists(executable)) return;
    yield* fileSystem.remove(installRoot, { recursive: true, force: true });
    yield* fileSystem
      .rename(staged, installRoot)
      .pipe(
        Effect.catch((cause) =>
          fileSystem
            .exists(executable)
            .pipe(Effect.flatMap((published) => (published ? Effect.void : Effect.fail(cause)))),
        ),
      );
  }, Effect.scoped);

  // A crash leaves its staging directory behind; under the lock no other install is using one.
  const removeAbandonedStaging = Effect.fnUntraced(function* (pkg: CopilotCliPackage) {
    const prefix = stagingPrefix(pkg);
    for (const name of yield* fileSystem.readDirectory(input.installDir)) {
      if (name.startsWith(prefix)) {
        yield* fileSystem.remove(path.join(input.installDir, name), {
          recursive: true,
          force: true,
        });
      }
    }
  });

  return Effect.gen(function* () {
    if (target === undefined) {
      return yield* new CopilotCliInstallError({
        detail: `GitHub Copilot does not support ${hostPlatform}-${hostArch}.`,
      });
    }
    const name = `${COPILOT_CLI_PACKAGE_VERSION}-${target.platform}`;
    const installRoot = path.join(input.installDir, name);
    const executable = path.join(
      installRoot,
      "prebuilds",
      target.platform,
      target.platform.startsWith("win32") ? "copilot-runtime.exe" : "copilot-runtime",
    );
    const installed = yield* fileSystem.exists(executable).pipe(Effect.orElseSucceed(() => false));
    if (installed) return executable;

    yield* fileSystem.makeDirectory(input.installDir, { recursive: true });
    const lockPath = `${installRoot}.lock`;
    const token = yield* random.uuidV4();
    yield* acquireLock(lockPath, token);
    yield* Effect.gen(function* () {
      // Another process may have finished the install while this one waited for the lock.
      if (yield* fileSystem.exists(executable)) return;
      yield* removeAbandonedStaging(target).pipe(Effect.ignore);
      yield* download(target, installRoot, executable).pipe(
        Effect.timeoutOrElse({
          duration: DOWNLOAD_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new CopilotCliInstallError({ detail: `Timed out downloading ${target.url}.` }),
            ),
        }),
      );
    }).pipe(Effect.ensuring(releaseLock(lockPath, Option.some(token))));
    return executable;
  }).pipe(Effect.mapError(fail("The download could not be saved.")));
});

export type CopilotCliInstall = Effect.Effect<string, CopilotCliInstallError>;

/** The installer for this T3 Code home, which keeps the CLI in `tools/copilot-cli`. */
export const makeHostCopilotCliInstaller = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv,
) {
  const { paths } = yield* ProviderHost.ProviderHost;
  const path = yield* Path.Path;
  return yield* makeCopilotCliInstaller({
    installDir: path.join(paths.baseDir, "tools", "copilot-cli"),
    environment,
  });
});
