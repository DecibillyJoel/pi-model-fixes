# pi-model-fixes

Pi extensions that fix common model failures for every provider: a stop guard, an image guard, and a reasoning-replay fix.

## What it does

The package has one extension:

| Part | Path | What it does |
| --- | --- | --- |
| Model fixes | `extensions/model-fixes/index.ts` | Registers the stop guard, the image guard and the reasoning-replay fix. All three run for every provider. |

With this package you can:

- Keep a long run going when the model stops early.
- Keep an image request under the provider's byte limit.
- Fix a resumed session that returns `400 missing_tool_call_reasoning`.

## Install

```sh
pi install git:github.com/DecibillyJoel/pi-model-fixes
```

pi loads the entry point declared under the `pi` key in `package.json`: `extensions/model-fixes/index.ts`. To install by hand instead, copy or link this repository into the pi extension search path.

## Use

The three fixes start with pi. They need no command.

## Configuration

The extension reads and writes the `modelFixes` key in `~/.pi/agent/settings.json`.

| Key | Meaning |
| --- | --- |
| `modelFixes` | Settings for the stop guard and the image guard. See [Stop guard](#stop-guard) and [Image guard](#image-guard). |

The default block:

```json
"modelFixes": {
  "stopGuard": {
    "enabled": true,
    "provider": "openrouter",
    "model": "~typesafe/jev-latest",
    "maxContinuations": 50
  },
  "imageGuard": {
    "enabled": true,
    "maxRequestBytes": 4500000
  }
}
```

## Stop guard

The stop guard continues a run that ends on plain text before the work is complete. The guard asks a classifier model to judge the stop as intended or unintended. An intended stop ends the run. An unintended stop requests one more turn.

The extension calls the classifier through pi's model registry for each text stop without `✅`. Each call costs money. The guard fails closed: an error or a missing classifier ends the run.

```json
"stopGuard": {
  "enabled": true,
  "provider": "openrouter",
  "model": "~typesafe/jev-latest",
  "maxContinuations": 50
}
```

| Key | Meaning |
| --- | --- |
| `enabled` | Turns the guard on or off. |
| `provider` | The provider that serves the classifier model. |
| `model` | The classifier model. |
| `maxContinuations` | The most continuations in one user turn. Default 50. Range 1 to 500. The guard clamps a value outside the range to the nearest limit. |

The guard runs for every provider. When the guard is on, the extension adds one line to the system prompt. The line tells the model to end a finished turn with `✅` and never send `✅` while work remains. A message with `✅` ends the run with no classifier call. A new user turn resets the count.

The guard skips judgement in these cases:

- The message is not an assistant message.
- The stop reason is `error` or `aborted`.
- The message contains a tool call.
- The text is empty.
- The text contains `✅`.

If the classifier is missing, the guard warns once and ends the run. The guard reads the `modelFixes` settings on each stop.

## Image guard

The image guard keeps a request under the provider's byte limit. The guard changes only the request that pi sends. The stored history keeps every image.

The limit is the model `inputLimits.maxRequestBytes` when the model declares one. Otherwise the limit is `imageGuard.maxRequestBytes`.

The guard reserves 300 000 bytes for the request margin and counts the non-image bytes. The image budget is the limit minus both, with a floor of 150 000 bytes. The guard works in two steps:

1. It replaces each image block older than the newest image message with a short text note.
2. It shrinks each image in the newest image message to one shared budget of at least 20 000 bytes per image.

When a shrink fails, the guard replaces that image with a text note. The guard caches each resize result. A request within the limit passes through unchanged.

```json
"imageGuard": {
  "enabled": true,
  "maxRequestBytes": 4500000
}
```

| Key | Meaning |
| --- | --- |
| `enabled` | Turns the guard on or off. |
| `maxRequestBytes` | The byte cap for one request. Default 4 500 000. A model `inputLimits.maxRequestBytes` overrides it. |

The default resize profile is 2000 pixels wide, 2000 pixels high, 4 000 000 bytes and JPEG quality 80. A model `inputLimits.images.resize` overrides the profile.

## Reasoning replay fix

pi replays session history without server state. A gateway that validates reasoning items rejects a replayed tool-call turn when that turn has no non-empty `reasoning_text` item. The gateway returns `400 missing_tool_call_reasoning`.

A reasoning model sometimes emits a tool call without reasoning tokens. That turn has no reasoning item. Every retry, resume or steer then sends the same items and fails again.

The fix adds a `thinking` block before the tool call of an affected turn. pi replays a thinking block through its `thinkingSignature` JSON, so the gateway receives a complete reasoning item.

The placeholder text is `(reasoning not captured for this turn)`. Existing item ids stay unchanged.

| Hook | What it does |
| --- | --- |
| `context` | Runs on each request, on a pi-managed clone. Heals stored history and resumes. Stamps each tool-call turn with the request target identity when the target is a reasoning model. |
| `message_end` | Replaces the finalized assistant message before tool execution and before persistence. A new turn does not add a defect. |
| `session_start` | Runs on `resume`, `reload` and `fork`. Scans the stored branch and appends branch-relative `context_edit` entries. The session file on disk then holds the healed turn. |

The fix is provider-agnostic. It acts on the request target, not on the model of the turn. The fix skips a non-reasoning target.

The `context_edit` entry is idempotent. It preserves earlier edits. The append-only session file is never rewritten.

A healed session keeps its `thinking` blocks after you remove the extension.

The `session_start` hook needs internal pi APIs: `context.modelRegistry.find(...)`, `sessionManager.buildSessionProjection()` and `appendContextEdit(...)`. A pi release can change them without a changelog entry.

## Behaviour notes

1. The guards read their settings on each event. A settings change applies to the next stop or request.
2. The image guard runs on a copy of the message list. The stored history keeps every image.
3. The stop guard warns once when the classifier is missing. The run ends at that stop.

## Uninstall

```sh
pi uninstall git:github.com/DecibillyJoel/pi-model-fixes
```

Then remove the `modelFixes` key from `~/.pi/agent/settings.json` if you no longer want the settings.

## Development

No build step. The files are plain TypeScript sources that pi loads directly.

Typecheck against the pi types that the dev dependencies install:

```sh
npm install
npm run typecheck
```

Run the tests:

```sh
npm test
```

`npm install` fetches the pi packages that `tsconfig.json` needs to resolve the types.

## License

MIT.
