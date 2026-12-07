import { CustomModelSetting, makeProviderSettingsSchema, TrimmedString } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const GitHubCopilotSettings = makeProviderSettingsSchema(
  {
    // Off by default: users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // Empty runs the CLI T3 Code installs for its SDK, which always speaks the SDK's protocol.
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description:
          "Path to a GitHub Copilot CLI to run instead of the one T3 Code installs. Leave empty to use that one.",
        providerSettingsForm: { placeholder: "Installed by T3 Code", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath"],
  },
);
export type GitHubCopilotSettings = typeof GitHubCopilotSettings.Type;
