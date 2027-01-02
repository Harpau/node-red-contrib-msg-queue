# msg-queue verification map

The maintained source for verifying what a user of this package can do. Read this
index before driving, then use the feature file as the recipe.

## Baseline

- Start each feature file from a fresh `mq launch` and end it with `mq stop`. A
  launch takes about 5 seconds, which is less work than restoring a used state.
- `mq` stands for `.claude/skills/verify-msg-queue/scripts/mq-verify.js`, run from
  the repository root.
- Three tabs are loaded, all queues are empty and have nothing to release:

| Tab | Source | Queue | Control nodes |
| --- | --- | --- | --- |
| `msg queue: basics` | `examples/01-basics.json` | `my queue` | `c0ffee0000000107` (number), `c0ffee0000000109` (reset), both unnamed |
| `msg queue: one at a time` | `examples/02-one-at-a-time.json` | `jobs` | `after each job` (fixed 1), `operator` |
| `verify` | `fixtures/verify-tab.json` | `vq` | `ctl set` (`msg.payload`, replaces), `ctl add` (`msg.payload`, adds), `ctl fixed 1` |

- On `verify`, `store 1-5` sends the payloads 1 to 5 as five messages, and
  `store 6` sends one. `vq` ends in the debug node `out`, every error in the debug
  node `caught`.

## Conventions

- Commands are literal. Run the bullets in order: later ones use the state of
  earlier ones.
- Text after the command is what must be observed. Anything else is a finding:
  report it, do not adapt the recipe until it passes.
- Quote the feature ID, the entry point and the run id with each result.
- If a path cannot be reached, report the command, its error and the missing
  precondition. Do not count it as verified through another path.

## Feature entry contract

One H1 and a paragraph on the visible behavior, then exactly these H2 sections:
`Sub-features`, `How to get to it (user POV)`, `Driving it with mq-verify`
(starts with `Preconditions:`), `Gotchas`. Keep implementation details out.

## Features

- [Store and release](./store-and-release.md): store, release a number, pass
  through, stop, empty the queue.
- [Control options](./control-options.md): adding to the number, a fixed number,
  invalid numbers.
- [One at a time](./one-at-a-time.md): the feedback loop of the second example.
- [Persistence](./persistence.md): deploy, restart, kill, deleted and restored
  queues.
- [Editor](./editor.md): dialogs, validation, deploy question, import, help,
  German.

## Not mapped

Covered by `npm run test:e2e` or `npm test`, without a recipe here: queues in
subflows, a second Node-RED on the same storage, HTTP messages with `msg.req`,
Buffers, Dates and Maps, `msgQueueDir`, `msg.status.queued` for `status` nodes, a
full disk, and a kill in the middle of a long release.
