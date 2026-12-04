# Model preset log

Changes to the built-in agent model lists in `src/config.ts` (`DEFAULT_AGENTS`), newest first.

`scripts/model-check.ts` runs daily and raises a desktop alert when a provider's lineup changes (its own log: `~/.local/state/gw/model-check.md`). When you act on one, record it here.

## 2026-12-04

- **Codex:** `gpt-6-astra` → `gpt-6.2-astra`, `gpt-6.1-sol` → `gpt-6.2-sol` (default). Luna and terra unchanged (no newer ones served); `gpt-5.6-sol`/`-terra` are no longer served.
- **Claude, Grok, agy:** unchanged. `grok-4.7-build-fast` is served but not added (a speed variant of the default).

## 2026-11-22

- **Claude:** `claude-fable-5-1` → `claude-fable-5-2`, `claude-sonnet-5` → `claude-sonnet-5-5` (now the default), `claude-haiku-4-5` → `claude-haiku-5-5` (also the namer and the `haiku` inference). Opus 5.5 unchanged.
- **Codex:** `gpt-6-sol` → `gpt-6.1-sol` (default), `gpt-5.6-terra` → `gpt-6.1-terra`. Astra and luna unchanged.
- **Grok:** added `grok-4.7` as the default, dropped `grok-4.5`. List is now `grok-4.7`, `grok-4.6`.
- **agy:** unchanged. Not installed here.

## 2026-09-24

- **Claude:** `claude-opus-5` → `claude-opus-5-5`. Fable 5.1, Sonnet 5, Haiku 4.5 unchanged.
- **Codex:** added the gpt-6 line. List is now `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-terra`. Default `gpt-5.6-terra` → `gpt-6-sol`. Dropped `gpt-5.6-sol`, `gpt-5.6-luna`, `gpt-5.5`.
- **Grok:** unchanged (`grok-4.6`, `grok-4.5`). Checked unauthenticated, so this may be the CLI's fallback list.
- **agy:** unchanged. Not installed here; checked against public sources only.
