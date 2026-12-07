import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { sha512 } from "@noble/hashes/sha2";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as AcpErrors from "effect-acp/errors";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Builds the test archive with the system tar.
import * as NodeChildProcess from "node:child_process";

import {
  type CopilotCliPackage,
  copilotCliPlatform,
  makeCopilotCliInstaller,
} from "./copilotCliInstall.ts";
import { resolveCopilotCli } from "./copilotSdkClient.ts";

const URL = "https://registry.example/copilot-sdk-linux-x64.tgz";
const RUNTIME = ["prebuilds", "linux-x64", "copilot-runtime"] as const;

/** A tarball laid out like an npm platform package, plus any stray top-level files. */
const makeArchive = Effect.fnUntraced(function* (strayFiles: ReadonlyArray<string> = []) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-cli-archive-" });
  const runtime = path.join(root, "package", ...RUNTIME);
  yield* fileSystem.makeDirectory(path.dirname(runtime), { recursive: true });
  yield* fileSystem.writeFileString(runtime, "#!/bin/sh\n");
  for (const file of strayFiles) yield* fileSystem.writeFileString(path.join(root, file), "");
  const tar = cliArchiveTarCommand(yield* HostProcess.Platform, yield* HostProcess.Environment);
  NodeChildProcess.execFileSync(
    tar,
    ["-czf", "package.tgz", "-C", root, "package", ...strayFiles],
    { cwd: root },
  );
  return yield* fileSystem.readFile(path.join(root, "package.tgz"));
});

const packageFor = (bytes: Uint8Array): CopilotCliPackage => ({
  platform: "linux-x64",
  url: URL,
  integrity: `sha512-${Base64.encode(sha512(bytes))}`,
});

const serve = (bytes: Uint8Array, downloads: { count: number }) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        downloads.count += 1;
        return HttpClientResponse.fromWeb(request, new Response(Uint8Array.from(bytes)));
      }),
    ),
  );

it.effect("downloads the CLI into its own directory once, and runs it from there", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const installDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-cli-" });
    const bytes = yield* makeArchive();
    const downloads = { count: 0 };
    const install = yield* makeCopilotCliInstaller({
      installDir,
      package: packageFor(bytes),
      environment: process.env,
    }).pipe(Effect.provide(serve(bytes, downloads)));

    const first = yield* install;
    const second = yield* install;

    assert.strictEqual(first, path.join(installDir, "2.0.8-linux-x64", ...RUNTIME));
    assert.strictEqual(second, first);
    assert.strictEqual(downloads.count, 1);
    // Only the finished install remains: no lock and no staging directory.
    assert.deepEqual(yield* fileSystem.readDirectory(installDir), ["2.0.8-linux-x64"]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
  ),
);

it.effect("installs nothing from a download that fails its checksum or leaves its package", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const installDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-cli-" });
    const install = (bytes: Uint8Array, pkg: CopilotCliPackage) =>
      makeCopilotCliInstaller({ installDir, package: pkg, environment: process.env }).pipe(
        Effect.flatten,
        Effect.provide(serve(bytes, { count: 0 })),
        Effect.flip,
      );

    const genuine = yield* makeArchive();
    const tampered = yield* install(genuine, { ...packageFor(genuine), integrity: "sha512-AAAA" });
    const stray = yield* makeArchive(["evil.sh"]);
    const escaping = yield* install(stray, packageFor(stray));

    assert.include(tampered.message, "does not match its published checksum");
    assert.include(escaping.message, "contains a file outside its package");
    assert.deepEqual(yield* fileSystem.readDirectory(installDir), []);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
  ),
);

it.live("recovers from a crashed install, and keeps an install another process published", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const installDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-cli-" });
    // The crashed install left its lock and its staging directory.
    const lockPath = path.join(installDir, "2.0.8-linux-x64.lock");
    yield* fileSystem.writeFileString(lockPath, "crashed");
    yield* fileSystem.utimes(lockPath, 0, 0);
    yield* fileSystem.makeDirectory(
      path.join(installDir, ".2.0.8-linux-x64-crashed", "extracted"),
      {
        recursive: true,
      },
    );
    const bytes = yield* makeArchive();
    const install = yield* makeCopilotCliInstaller({
      installDir,
      package: packageFor(bytes),
      environment: process.env,
    }).pipe(Effect.provide(serve(bytes, { count: 0 })));

    const executable = yield* install;
    yield* fileSystem.writeFileString(executable, "published by another process");
    yield* install;

    assert.deepEqual(yield* fileSystem.readDirectory(installDir), ["2.0.8-linux-x64"]);
    assert.strictEqual(
      yield* fileSystem.readFileString(executable),
      "published by another process",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
  ),
);

it.effect("says to install tar when there is none to unpack the download", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const installDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "copilot-cli-" });
    const bytes = yield* makeArchive();
    const failure = yield* makeCopilotCliInstaller({
      installDir,
      package: packageFor(bytes),
      environment: { SystemRoot: "Z:\\no-such-windows" },
    }).pipe(
      Effect.flatten,
      Effect.provide(serve(bytes, { count: 0 })),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.flip,
    );

    assert.include(failure.message, "Install tar, then restart T3 Code.");
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto)),
  ),
);

it("picks the platform package the SDK would load", () => {
  assert.strictEqual(copilotCliPlatform("linux", "x64", true), "linuxmusl-x64");
  assert.strictEqual(copilotCliPlatform("darwin", "arm64", false), "darwin-arm64");
  assert.strictEqual(copilotCliPlatform("win32", "arm64", false), "win32-arm64");
  assert.isUndefined(copilotCliPlatform("freebsd", "x64", false));
  assert.isUndefined(copilotCliPlatform("linux", "ia32", false));
});

it.effect("runs the CLI in Binary path instead, and says so when it is missing", () =>
  Effect.gen(function* () {
    const install = Effect.die("Binary path must not install the CLI");
    assert.strictEqual(
      yield* resolveCopilotCli(process.execPath, process.env, install),
      process.execPath,
    );

    const missing = yield* resolveCopilotCli("no-such-copilot-cli", process.env, install).pipe(
      Effect.flip,
    );
    assert.strictEqual(missing._tag, "CopilotCliNotFoundError");
    assert.include(missing.message, "clear it to use the CLI T3 Code installs");
    // The adapter wraps it in a spawn error; the thread still shows what to fix.
    const spawn = new AcpErrors.AcpSpawnError({ command: "no-such-copilot-cli", cause: missing });
    assert.strictEqual(knownProviderFailureMessage({ cause: spawn }), missing.message);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto))),
);
