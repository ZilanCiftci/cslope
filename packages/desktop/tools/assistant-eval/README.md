# The assistant's evaluation

A repeatable measure of how well the AI assistant does the work (issue #230): about twenty tasks on synthetic models, played through the app's own conversation, tools and store against a real provider or a model server on this computer, and a table of the outcome.

Not part of CI: a run sends the tasks' models and prompts to the provider you give, with your key, and costs tokens. The unit tests (`harness.test.ts`, `config.test.ts`, in the desktop test suite) run the same plumbing against a scripted provider, without a network.

## What is here

- `models/*.json`: the starting models, synthetic sections in the engine's definition format, with optional analysis options and locks. No client data.
- `tasks.ts`: the tasks. Each has a starting model, the user's prompts, how the user answers an unlock question, a check of the model (and, for results, of the answer) with tolerances, and a scripted reference solution. Tasks that need a tool of phase 5 (`run_analysis`, `duplicate_model`, …; issue #229) name it in `needs` and are skipped until the app has it.
- `harness.ts`: plays a task through `conversation.ts` with a transport over the app's provider adapters (`electron/assistant`), answers unlock questions, and grades the run.
- `providers.ts`: that transport, the token meter, and the scripted provider (the tasks' reference solutions in either provider's wire format).
- `run.ts`, `eval.run.ts`, `vitest.config.ts`: the runner. It runs in the renderer tests' environment (jsdom and the engine), so the conversation and the tools run as in the app.

## Outcomes

| Outcome | Meaning |
|---|---|
| solved | The task's check passed. |
| wrong | The check failed after the assistant changed the model. |
| refused | The check failed and nothing was changed: the assistant declined, asked back or only answered. |
| error | The check failed and the provider or the loop reported an error (shown in the notes). |
| skipped | The task needs a tool the app does not have, or is outside the basic tool set in a `--basic-tools` run. |

The table also gives per task the turns (requests to the provider, over all prompts), the tool calls, the input and output tokens as the provider reported them ("–" when it reported none) and the time.

## Run it

From `packages/desktop`, with the dependencies installed. The key is read from an environment variable only (`CSLOPE_EVAL_KEY`, or the variable `--key-env` names), never from a flag; nothing is sent without a provider, a model and a key or base URL given at run time, and nothing is stored but the table.

Against the Anthropic API:

```
CSLOPE_EVAL_KEY=<your key> bun tools/assistant-eval/run.ts --provider anthropic --model <model name>
```

Against an OpenAI-compatible endpoint, hosted (https only):

```
CSLOPE_EVAL_KEY=<your key> bun tools/assistant-eval/run.ts --provider openai-compatible --base-url https://<host>/v1 --model <model name>
```

Against a local model: start a model server on this computer that serves the OpenAI chat completions format with tool calls, then give its address (plain http is allowed for localhost only, as in the app; a local server usually needs no key):

```
bun tools/assistant-eval/run.ts --provider openai-compatible --base-url http://localhost:<port>/v1 --model <model name>
```

Without a network, to try the runner itself (the reference solutions, all solved):

```
bun tools/assistant-eval/run.ts --scripted
```

To set the model's effort as the panel's selector does, add `--effort low`, `--effort medium` or `--effort high`: it is sent as `output_config.effort` to the Anthropic API (with a larger `max_tokens`, as thinking counts toward it) and as `reasoning_effort` to an OpenAI-compatible endpoint. Give it only for a model that takes it; the provider refuses the request otherwise. The table's header names the level.

With a small local model, add `--basic-tools` to give it the app's basic tool set (File › Assistant settings › Basic tool set); only the tasks marked `basic` in `tasks.ts` are played, the others are skipped.

Other flags: `--only <id,id>` runs some tasks, `--repeat <n>` runs each task n times (models do not answer the same way each time), `--out <folder>` writes the table elsewhere (default `tools/assistant-eval/results`), `--no-usage` stops asking an OpenAI-compatible endpoint for token counts (the runner adds `stream_options.include_usage` to its requests, which the app does not; leave it out if a server rejects it). Each flag has an environment variable of the same name (`CSLOPE_EVAL_PROVIDER`, `CSLOPE_EVAL_BASE_URL`, `CSLOPE_EVAL_MODEL`, …; see `config.ts`).

The runner prints a line per task and the table, and writes `<date>_<model>.md` and `.json` to the output folder. The files hold the provider, host and model, never the key.

Behind a proxy, Node's fetch uses `HTTPS_PROXY` only with `NODE_USE_ENV_PROXY=1`.

## Adding a task

Add it to `TASKS` in `tasks.ts`, on one of the models or a new synthetic one in `models/`. Check what the user asked for with tolerances, not the wording of the answer; check also that nothing else moved where that is the point (the options, the locks). Give it a reference solution: the unit tests play it and require it to be solved, which shows the check can pass.
