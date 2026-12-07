# GitHub Copilot

T3 Code can run GitHub Copilot as its own provider. The first time it starts the provider, it
downloads the Copilot CLI that matches its Copilot SDK (about 100 MB) into `tools/copilot-cli` in
its home directory, so there is nothing to install. This is separate from Copilot in the [ACP Registry](./providers-acp.md),
which keeps working as before.

GitHub Copilot is an early-access provider, and it relies on an experimental Copilot API.

## Set it up

1. Sign in to GitHub with `gh auth login`, or with `copilot login` if you have the
   [Copilot CLI](https://github.com/github/copilot-cli).
2. Enable **GitHub Copilot** in **Settings > Providers**.

To run a Copilot CLI of your own instead, set **Binary path** in the provider's settings.

## Steering a running turn

Send a follow-up while Copilot works, with or without images. It stops the tool the main agent is
running and answers right away, while background agents keep working.

## Approvals

When Copilot asks to run something, type a reason in the composer to decline with feedback. Copilot
reads the reason and carries on.

Commands Copilot judges to be read-only, such as `ls` or `git status`, run without asking.

## Plans

In Plan mode, Copilot's plan appears as a proposal and it waits for you. Choose **Implement** to run
it, or send feedback to refine it.

## Reasoning and Auto tiers

Models that support reasoning show a **Reasoning** level in the model picker. Selecting **Auto**
(or **Copilot Fusion**) exposes any routing tiers advertised by the Copilot CLI for your account.

## Account quota and usage statistics

T3 Code reads your Copilot account quota and reset dates directly from the Copilot SDK
(`account.getQuota`) and parses local Copilot session transcripts under
`~/.copilot/session-state/*/events.jsonl` for the Usage dashboard.

T3 Code session instructions are appended via the Copilot SDK `systemMessage` hook rather than
prepended to the first user message.

## Rewind, forks, compaction, and commands

- **Edit from here** rewinds the conversation, and Copilot forgets the turns you removed.
- Fork a thread from any Copilot response.
- `/compact` compacts the conversation.
- Copilot's own slash commands appear in the composer.

## MCP Apps

MCP tools that come with an interface show it in the thread.

## Background agents

Stop a running background agent from **Lineage** without ending the turn.

## Generated text

Copilot can write thread titles, commit messages, branch names, pull request titles and
descriptions, and review guides when you select it for text generation in **Settings**. It is not
chosen automatically, because generated text uses your Copilot quota.

Review guides can only read the checkout and run `git diff`, `git log`, and `git show`. They are not
available on Windows, so choose another model for them there.

## If Copilot reports it is not compatible

This only happens when **Binary path** points at a Copilot CLI that speaks a different protocol than
T3 Code. Clear **Binary path** to use the copy T3 Code installs, which always matches it.
