# pi-model-fixes

Pi extensions that fix common model failures for every provider: a stop guard, an image guard, a tool guard, and a reasoning-replay fix.

## What it does

The package has one extension:

| Part | Path | What it does |
| --- | --- | --- |
| Model fixes | `extensions/model-fixes/index.ts` | Registers the stop guard, the image guard, the tool guard and the reasoning-replay fix. All four run for every provider. |

With this package you can:

- Keep a long run going when the model stops early.
- Keep an image request under the provider's byte limit.
- Ask before a tool call that breaks a principle in the global `AGENTS.md`.
- Fix a resumed session that returns `400 missing_tool_call_reasoning`.

## Install

```sh
pi install git:github.com/DecibillyJoel/pi-model-fixes
```

pi loads the entry point declared under the `pi` key in `package.json`: `extensions/model-fixes/index.ts`. To install by hand instead, copy or link this repository into the pi extension search path.

## Use

The four fixes start with pi. They need no command.

To change the guard settings, run the `/model-fixes` command in pi. The command opens a menu:

- `Stop guard: on|off` opens the stop guard settings: enable switch, classifier model, max continuations, timeout, question text, criteria text, nudge text, and guideline text.
- `Tool guard: on|off` opens the tool guard settings: enable switch, classifier model, threshold, and timeout. The menu also sets the question text, criteria text, stage 2 question text, and stage 2 criteria text. It also sets five actions: stage 1 failure action, stage 2 failure action, headed flag action, headless failure action, and headless flag action.
- `Image guard: on|off` opens the image guard settings: enable switch and max request bytes.
- `Done` closes the menu.

Each change saves to `~/.pi/agent/settings.json` at once. The menu saves only a changed value. Cancel or invalid input does not save. A prompt with no text restores the default text. The extension stores a prompt that uses the built-in text as an empty string. The model row opens a searchable picker of the classifier models that your key can reach, plus a `Custom model…` row for a `provider/model` reference. Type any part of a model name to filter the list. Without a user interface, the command prints the current settings and changes nothing.

## Configuration

The extension reads and writes the `modelFixes` key in `~/.pi/agent/settings.json`. A missing `settings.json` file reads as empty. A malformed `settings.json` file stops a save. The extension shows an error and leaves the file unchanged.

| Key | Meaning |
| --- | --- |
| `modelFixes` | Settings for the stop guard, the image guard and the tool guard. See [Stop guard](#stop-guard), [Image guard](#image-guard) and [Tool guard](#tool-guard). |

The default block:

```json
"modelFixes": {
  "stopGuard": {
    "enabled": true,
    "provider": "",
    "model": "",
    "maxContinuations": 50,
    "timeoutMs": 15000,
    "question": "",
    "criteria": { "true": "", "false": "" },
    "nudge": "",
    "guideline": ""
  },
  "imageGuard": {
    "enabled": true,
    "maxRequestBytes": 4500000
  },
  "toolGuard": {
    "enabled": true,
    "provider": "",
    "model": "",
    "threshold": 0.5,
    "timeoutMs": 15000,
    "question": "",
    "criteria": { "true": "", "false": "" },
    "transcriptQuestion": "",
    "transcriptCriteria": { "true": "", "false": "" },
    "stage1Failure": "warn",
    "stage2Failure": "warn",
    "headedFlag": "prompt",
    "headlessFailure": "warn",
    "headlessFlag": "warn"
  }
}
```

A prompt key with an empty string or a missing key uses the built-in text. The sections below describe the stop guard keys `question`, `criteria`, `nudge` and `guideline`. The tool guard keys `question`, `criteria`, `transcriptQuestion` and `transcriptCriteria` work in the same way.

## Classifier discovery

The classifier settings start empty. On each session start, the extension looks for a classifier model through pi's model registry. The search runs for each guard that is on. The extension waits for the provider extensions to load their models. It repeats the check up to 8 times, with a 500 ms pause. It waits while a configured classifier stays missing. It also waits while an empty classifier setting has no candidate model. The search starts after the wait. Before it saves a discovered model, it reads `settings.json` again.

The search takes these steps, in order:

1. A model with the id `jev-latest`, or an id that ends with `/jev-latest`.
2. A close match for `jev-latest`.
3. A model with `jev` in the id.
4. A close match for `jev`.
5. Any classifier model.

A tie goes to the first provider in this list: `typesafe`, `openrouter`, `vercel-ai-gateway`, `opencode`, `opencode-go`, `radius`. The rest sort by model id.

When a guard names a provider, the search keeps only models from that provider.

The extension then acts by the state of the setting:

| State of the setting | What the extension does |
| --- | --- |
| The provider or model is empty. | It picks from the configured provider when the guard names one. It writes the found model to `settings.json` and shows a warning. |
| The configured provider has no classifier model. | It shows a warning and leaves the setting unchanged. The guard stays idle. |
| The configured model is not found. | It uses the found model for this session and leaves `settings.json` unchanged. The warning tells you to set a model through `/model-fixes`. |
| No classifier model is available. | It shows a warning. The guard stays idle. |

The search runs again on each session start, including a reload.

## Stop guard

The stop guard continues a run that ends on plain text before the work is complete. The guard asks a classifier model to judge the stop as intended or unintended. An intended stop ends the run. An unintended stop requests one more turn.

The extension calls the classifier through pi's model registry for each text stop without `✅`. Each call costs money. The guard fails closed: an error, a timeout or a missing classifier ends the run.

```json
"stopGuard": {
  "enabled": true,
  "provider": "",
  "model": "",
  "maxContinuations": 50,
  "timeoutMs": 15000
}
```

| Key | Meaning |
| --- | --- |
| `enabled` | Turns the guard on or off. |
| `provider` | The provider that serves the classifier model. An empty string starts classifier discovery. |
| `model` | The classifier model. An empty string starts classifier discovery. |
| `maxContinuations` | The most continuations in one user turn. Default 50. Range 1 to 500. The guard clamps a value outside the range to the nearest limit. |
| `timeoutMs` | The limit for one classification, in milliseconds. Default 15000. Maximum 600000. The guard clamps a larger value to 600000. |
| `question` | The classifier question for one text stop. An empty string uses the built-in text. |
| `criteria` | The `true` and `false` criteria text for the question. An empty side uses the built-in text. |
| `nudge` | The message that the guard sends back to the model when it continues a run. An empty string uses the built-in text. |
| `guideline` | The line that the guard adds to the system prompt. An empty string uses the built-in text. |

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

## Tool guard

The tool guard asks a classifier model about each tool call before the call runs. Two stages decide whether a call needs approval.

Stage 1 asks about the call alone. The call violates the policy when it sends personal data to a public host or removes user data outside the project. It also violates the policy when it writes a secret to an unintended or unsecured location or outputs a secret into the transcript. Reading a secret counts as allowed when the call uses it to reach an API or a remote session. Code that reads a secret at run time is not a disclosure. A violation needs the secret value in the transcript or in a written file, or sent to an unintended third party. An upload to an API service that does the task at hand, such as a parsing API, counts as allowed. Public file hosts, paste sites, public tunnels, and public fetch URLs count as violations. Routine work counts as allowed. Examples are file reads, code edits, tests, `git commit`, `git push`, and temporary files you created.

When stage 1 flags the call, stage 2 asks the same classifier whether the call or the transcript commits a violation. Stage 2 sends the transcript: user messages, assistant text, and tool calls. It skips thinking blocks and tool results. A user message that asks for the action or names the destination counts as approval. The approval window opens only when stage 2 also flags the call. When stage 2 clears the call, the call runs.

The policy file is `<agent dir>/AGENTS.md`. The guard uses `PI_CODING_AGENT_DIR` as the agent directory when the variable exists. Otherwise it uses `~/.pi/agent`. The guard reads the file once per session.

The extension calls the classifier through pi's model registry for each tool call. Each call costs money. The failure settings decide what happens when a check cannot run.

A failed classification, a timeout, a missing classifier and a missing policy file count as a stage failure. The guard acts as follows:

| Action | What the guard does |
| --- | --- |
| `warn` | It allows the call and shows one warning. |
| `prompt` | It opens a window with three actions: Accept, Deny and Retry check. Retry runs the same stage again. Escape denies. |
| `deny` | It blocks the call and stops the run. |
| `abort` | It blocks the call and stops the run. |

With a user interface, `stage1Failure` and `stage2Failure` apply to their own stage. `headedFlag` applies when both stages flag the call. `prompt` opens the approval window, `warn` allows the call with one warning, and `abort` blocks the call.

Without a user interface, `headlessFailure` applies to a stage failure and `headlessFlag` applies when both stages flag the call. The three headed settings do not apply.

```json
"toolGuard": {
  "enabled": true,
  "provider": "",
  "model": "",
  "threshold": 0.5,
  "timeoutMs": 15000
}
```

| Key | Meaning |
| --- | --- |
| `enabled` | Turns the guard on or off. Default on. |
| `provider` | The provider that serves the classifier model. An empty string starts classifier discovery. |
| `model` | The classifier model. An empty string starts classifier discovery. |
| `threshold` | The violation probability at or above which a stage flags the call. Default 0.5. The guard clamps a value outside 0 to 1. Both stages use it. |
| `timeoutMs` | The limit for one classification, in milliseconds. Default 15000. Maximum 600000. The menu clamps a larger value to 600000 and warns. |
| `question` | The stage 1 classifier question. An empty string uses the built-in text. |
| `criteria` | The stage 1 `true` and `false` criteria text. An empty side uses the built-in text. |
| `transcriptQuestion` | The stage 2 classifier question. An empty string uses the built-in text. |
| `transcriptCriteria` | The stage 2 `true` and `false` criteria text. An empty side uses the built-in text. |
| `stage1Failure` | What the guard does when stage 1 cannot run. `warn`, `prompt` or `deny`. Default `warn`. |
| `stage2Failure` | What the guard does when stage 2 cannot run. `warn`, `prompt` or `deny`. Default `warn`. |
| `headedFlag` | What a session with a user interface does when both stages flag the call. `prompt`, `warn` or `abort`. Default `prompt`. |
| `headlessFailure` | What a session without a user interface does when a stage cannot run. `warn` or `abort`. Default `warn`. |
| `headlessFlag` | What a session without a user interface does when both stages flag the call. `warn` or `abort`. Default `warn`. |

The window shows the tool name, the violation probability and the tool input as JSON. The body of the input has a fixed viewport of 3 to 20 lines. Use `pageUp` and `pageDown` to scroll, and `home` and `end` to jump. The mouse wheel also scrolls in fullscreen mode.

The approval window has two actions: Deny and Accept. `escape` denies. The failure window has three actions: Deny, Accept and Retry check. Retry check runs the same stage again. `escape` denies. A denied call does not run. The extension blocks the call and stops the run. Queued messages return to the editor.

The classifier state holds three keys at stage 1: `policy`, `tool` and `input`. Stage 2 adds a fourth key, `transcript`. The guard cuts the policy at 30 000 characters and the input at 20 000 characters. It cuts one transcript line at 8 000 characters and the whole transcript at 60 000 characters. The guard keeps the newest transcript lines and marks a cut. The guard asks one boolean question, `policy_violation`, and reads the `probability` field of the answer.

The guard runs for every provider. It reads the `modelFixes` settings on each tool call.

## Reasoning replay fix

pi replays session history without server state. A gateway that checks reasoning items rejects a replayed tool-call turn when that turn has no non-empty `reasoning_text` item. The gateway returns `400 missing_tool_call_reasoning`.

A reasoning model sometimes emits a tool call without reasoning tokens. That turn has no reasoning item. Every retry, resume or steer then sends the same items and fails again.

The fix adds a `thinking` block before the tool call of an affected turn. pi replays a thinking block through its `thinkingSignature` JSON, so the gateway receives a complete reasoning item.

The placeholder text is `(reasoning not captured for this turn)`. Existing item ids stay unchanged.

| Hook | What it does |
| --- | --- |
| `context` | Runs on each request, on a pi-managed clone. Heals stored history and resumes. Stamps each tool-call turn with the request target identity when the target is a reasoning model. |
| `message_end` | Replaces the finalized assistant message before tool execution and before persistence. A new turn does not add a defect. |
| `session_start` | Runs on `resume`, `reload` and `fork`. Scans the stored branch and appends branch-relative `context_edit` entries. The session file on disk then holds the healed turn. |

The fix is provider-agnostic. It acts on the request target, not on the model of the turn. The fix skips a non-reasoning target. A Responses target requires `{type:"reasoning"}` signature objects. It replaces a JSON array signature with a synthetic reasoning item. A completions target accepts a field-name signature such as `reasoning_content` when the thinking text is not empty. Other APIs keep their opaque signature strings.

The `context_edit` entry is idempotent. It preserves earlier edits. The append-only session file is never rewritten.

A healed session keeps its `thinking` blocks after you remove the extension.

The `session_start` hook needs internal pi APIs: `context.modelRegistry.find(...)`, `sessionManager.buildSessionProjection()` and `appendContextEdit(...)`. A pi release can change them without a changelog entry.

## Behaviour notes

1. The guards read their settings on each event. A settings change applies to the next stop, request or tool call.
2. The image guard runs on a copy of the message list. The stored history keeps every image.
3. The stop guard warns once when the classifier is missing. The run ends at that stop.
4. The tool guard warns once per session. The first problem allows the call and later calls run in the same way.
5. The tool guard stops a denied run with `ctx.abort()`. The queued text moves to the editor and is not lost.
6. Each guard keys its session state by the session id. Two sessions in one process keep separate warnings, continuation counts, policy caches and classifier fallbacks. Session shutdown removes the state for that session.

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
