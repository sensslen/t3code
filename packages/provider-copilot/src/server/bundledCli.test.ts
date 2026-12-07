import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as AcpErrors from "effect-acp/errors";

import { makeCopilotSdkClient, resolveCopilotCli } from "./copilotSdkClient.ts";

// regression: a Copilot CLI that updated itself past the SDK's protocol could not start at all
it.live("starts the CLI bundled with the SDK when no Binary path is set", () =>
  Effect.gen(function* () {
    const command = yield* resolveCopilotCli("", process.env);
    assert.isUndefined(command);

    // A stale override in the environment must not replace the bundled CLI.
    const env = { ...process.env, COPILOT_CLI_PATH: "no-such-copilot-cli" };
    const client = makeCopilotSdkClient({ command, args: [], env });
    // `start` rejects a CLI whose protocol the SDK does not support.
    const version = yield* Effect.promise(async () => {
      try {
        await client.start();
        return await client.version();
      } finally {
        await client.forceStop();
      }
    });

    assert.match(version, /^\d+\.\d+\.\d+/);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("runs the CLI in Binary path instead, and says so when it is missing", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* resolveCopilotCli(process.execPath, process.env), process.execPath);

    const missing = yield* resolveCopilotCli("no-such-copilot-cli", process.env).pipe(Effect.flip);
    assert.strictEqual(missing._tag, "CopilotCliNotFoundError");
    assert.include(missing.message, "clear it to use the CLI bundled with T3 Code");
    // The adapter wraps it in a spawn error; the thread still shows what to fix.
    const spawn = new AcpErrors.AcpSpawnError({ command: "no-such-copilot-cli", cause: missing });
    assert.strictEqual(knownProviderFailureMessage({ cause: spawn }), missing.message);
  }).pipe(Effect.provide(NodeServices.layer)),
);
