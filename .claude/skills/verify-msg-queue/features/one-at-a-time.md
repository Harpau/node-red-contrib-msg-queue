# One at a time

Jobs wait in a queue, and each finished job releases the next one through a control
node with the fixed number 1. The example stands for a worker that must not get a
second job before it has finished the first.

## Sub-features

- `loop-start` releases the first job with one click on `start`.
- `loop-next` releases a job only after the previous one is done.
- `loop-idle` passes the next job through at once when none is waiting.

## How to get to it (user POV)

- Example tab `msg queue: one at a time`.
- Main menu, *Import*, *Examples*, `@compeso/node-red-contrib-msg-queue`, `02-one-at-a-time` (see [Editor](./editor.md)).

## Driving it with mq-verify

Preconditions:

- Fresh `mq launch`, all doctor lines `ok`. `jobs` is empty.

- **Queue jobs.** Run `mq press "new job" 3` and `mq wait jobs "3 queued"`. Run `mq debug`: empty, nothing has started.
- **Start.** Run `mq press "start"` and `mq wait jobs "2 queued"`.
- **Next job.** Wait for the loop, 3 seconds per job. Run `mq wait jobs "1 queued"`, `mq wait jobs "0 queued"` and `mq wait jobs "passing next 1"`. Run `mq debug`: three `job done` entries with ascending timestamps.
- **Spacing.** Run `mq text ".red-ui-debug-msg-date"`: the three times are 3 seconds apart, so the jobs did not overlap.
- **Idle worker.** Run `mq press "new job"`, `mq wait jobs "0 queued"` and `mq wait jobs "passing next 1"`. Run `mq debug`: a fourth `job done`, without another click on `start`.
- **Proof.** Run `mq shot one-at-a-time`.

## Gotchas

- `start` while a job is running releases a second one next to it. That is documented on the tab, not a defect.
- A restart during the 3 seconds loses the job inside the `delay` node and with it the next request. The queue then waits for `start`.
