"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { Journal } = require("../lib/journal");
const codec = require("../lib/codec");
const registerMsgQueueNode = require("../nodes/msg-queue");
const { parseCount } = require("../nodes/msg-queue-control");
const { tempDir, tick, ticks, quiet, fastFs, copyRunning, segmentFiles, createRuntime, lastStatus, payloads } = require("./support");

function message(index) {
  return { _msgid: `id-${index}`, topic: "t", payload: index };
}

async function store(runtime, queue, from, to) {
  for (let i = from; i <= to; i += 1) {
    const result = await runtime.receive(queue, message(i));
    assert.equal(result.error, null);
    assert.deepEqual(result.sent, [], "a stored message is not sent");
  }
}

// Sends a command through a control node and waits until the queue has
// finished what the command started.
async function command(runtime, control, msg) {
  const result = await runtime.receive(control, msg);
  assert.equal(result.error, null, result.error && result.error.message);
  const queue = runtime.RED.nodes.getNode(control.queue);
  if (queue !== null) {
    await quiet(queue);
  }
  return result;
}

function range(from, to) {
  const out = [];
  for (let i = from; i <= to; i += 1) {
    out.push(i);
  }
  return out;
}

test("both node types are registered", (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  assert.deepEqual(Array.from(runtime.types.keys()).sort(), ["msg-queue", "msg-queue control"]);
});

test("a new queue stores every message and sends nothing", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  assert.deepEqual(lastStatus(queue), { fill: "grey", shape: "ring", text: 'msg-queue.status.holding {"queued":0,"remaining":0}', queued: 0, remaining: 0 });
  await store(runtime, queue, 1, 3);
  assert.deepEqual(queue.sent, []);
  assert.deepEqual(queue.getQueueState().queued, 3);
  assert.deepEqual(lastStatus(queue), { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":3,"remaining":0}', queued: 3, remaining: 0 });
  assert.deepEqual(queue.warnings, []);
  assert.deepEqual(queue.errors, []);
  await runtime.stop(queue);
});

test("a number releases that many of the oldest messages, in order", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 5);

  await command(runtime, control, { payload: 3 });
  assert.deepEqual(queue.sent, [message(1), message(2), message(3)]);
  assert.deepEqual(queue.getQueueState().queued, 2);
  assert.deepEqual(queue.getQueueState().remaining, 0);
  assert.deepEqual(lastStatus(queue), { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":2,"remaining":0}', queued: 2, remaining: 0 });

  // The count is used up: further messages are stored again.
  await store(runtime, queue, 6, 6);
  assert.equal(queue.sent.length, 3);
  await runtime.stop(queue);
});

test("with fewer stored messages, arriving messages are passed on until the count is reached", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 2);

  await command(runtime, control, { payload: 5 });
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  assert.deepEqual(lastStatus(queue), { fill: "green", shape: "ring", text: 'msg-queue.status.passing {"queued":0,"remaining":3}', queued: 0, remaining: 3 });

  for (let i = 3; i <= 5; i += 1) {
    const original = message(i);
    const result = await runtime.receive(queue, original);
    assert.equal(result.error, null);
    assert.equal(result.sent.length, 1);
    assert.equal(result.sent[0], original, "passed on as the very same object");
  }
  assert.equal(queue.getQueueState().remaining, 0);

  await store(runtime, queue, 6, 7);
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4, 5]);
  assert.equal(queue.getQueueState().queued, 2);
  await runtime.stop(queue);
});

test("a new number replaces the rest of the previous one and 0 stops", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();

  await command(runtime, control, { payload: 10 });
  assert.equal((await runtime.receive(queue, message(1))).sent.length, 1);
  assert.equal(queue.getQueueState().remaining, 9);

  // Replaced, not added: 2 instead of 9 + 2.
  await command(runtime, control, { payload: 2 });
  assert.equal(queue.getQueueState().remaining, 2);
  assert.equal((await runtime.receive(queue, message(2))).sent.length, 1);

  await command(runtime, control, { payload: 0 });
  assert.equal(queue.getQueueState().remaining, 0);
  await store(runtime, queue, 3, 4);
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  assert.deepEqual(lastStatus(queue), { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":2,"remaining":0}', queued: 2, remaining: 0 });
  await runtime.stop(queue);
});

test("several control nodes can drive the same queue", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const first = runtime.control("queue-1", "control-a");
  const second = runtime.control("queue-1", "control-b", { z: "flow-2" });
  await store(runtime, queue, 1, 6);

  await command(runtime, first, { payload: 1 });
  await command(runtime, second, { payload: 2 });
  assert.deepEqual(payloads(queue.sent), [1, 2, 3]);
  await command(runtime, first, { payload: 5 });
  await command(runtime, second, { payload: 0 });
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4, 5, 6]);
  assert.equal(queue.getQueueState().remaining, 0, "the last command applies");
  await runtime.stop(queue);
});

test("queues are independent of each other", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const first = runtime.queue("queue-1");
  const second = runtime.queue("queue-2");
  const control = runtime.control("queue-2");
  await store(runtime, first, 1, 2);
  await store(runtime, second, 11, 12);
  await command(runtime, control, { payload: 1 });
  assert.deepEqual(payloads(first.sent), []);
  assert.deepEqual(payloads(second.sent), [11]);
  assert.notEqual(first.directory, second.directory);
  await runtime.stop(first);
  await runtime.stop(second);
});

test("stored messages survive a restart", async (t) => {
  const userDir = tempDir(t);
  const before = createRuntime({ userDir });
  const queue = before.queue();
  await store(before, queue, 1, 4);
  await command(before, before.control(), { payload: 1 });
  assert.deepEqual(payloads(queue.sent), [1]);
  await before.stop(queue);

  const after = createRuntime({ userDir });
  const restarted = after.queue();
  assert.equal(restarted.getQueueState().queued, 3);
  assert.deepEqual(restarted.sent, []);
  assert.deepEqual(lastStatus(restarted), { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":3,"remaining":0}', queued: 3, remaining: 0 });
  assert.deepEqual(restarted.logs, [`msg-queue.log.restored ${JSON.stringify({ queued: 3, remaining: 0, directory: restarted.directory })}`]);

  await store(after, restarted, 5, 5);
  await command(after, after.control(), { payload: 10 });
  assert.deepEqual(restarted.sent, [message(2), message(3), message(4), message(5)]);
  await after.stop(restarted);
});

test("the remaining release count survives a restart", async (t) => {
  const userDir = tempDir(t);
  const before = createRuntime({ userDir });
  const queue = before.queue();
  await store(before, queue, 1, 1);
  await command(before, before.control(), { payload: 4 });
  assert.deepEqual(payloads(queue.sent), [1]);
  await before.stop(queue);

  const after = createRuntime({ userDir });
  const restarted = after.queue();
  after.flowsStarted();
  assert.equal(restarted.getQueueState().remaining, 3);
  assert.deepEqual(lastStatus(restarted), { fill: "green", shape: "ring", text: 'msg-queue.status.passing {"queued":0,"remaining":3}', queued: 0, remaining: 3 });
  for (let i = 2; i <= 4; i += 1) {
    assert.equal((await after.receive(restarted, message(i))).sent.length, 1);
  }
  await store(after, restarted, 5, 5);
  assert.deepEqual(payloads(restarted.sent), [2, 3, 4]);
  await after.stop(restarted);
});

test("a killed Node-RED process loses no stored message and repeats none", async (t) => {
  const userDir = tempDir(t);
  const crashed = path.join(tempDir(t), "userdir-after-crash");
  const before = createRuntime({ userDir });
  const queue = before.queue();
  await store(before, queue, 1, 5);
  await command(before, before.control(), { payload: 2 });
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  // No shutdown: the files are taken as they are at this moment.
  copyRunning(userDir, crashed);
  await before.stop(queue);

  const after = createRuntime({ userDir: crashed });
  const restarted = after.queue();
  assert.equal(restarted.getQueueState().queued, 3);
  await command(after, after.control(), { payload: 5 });
  assert.deepEqual(payloads(restarted.sent), [3, 4, 5]);
  await after.stop(restarted);
});

test("a release hands over one message per event loop turn", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 4);
  const done = runtime.receive(control, { payload: 3 });
  assert.deepEqual(queue.sent, []);
  for (let turn = 1; turn <= 3; turn += 1) {
    await tick();
    assert.deepEqual(payloads(queue.sent), range(1, turn));
  }
  await ticks(5);
  assert.deepEqual(payloads(queue.sent), [1, 2, 3]);
  assert.equal((await done).error, null);
  await runtime.stop(queue);
});

test("a burst of controls replaces the count before the next drain turn", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 50);
  const pending = Array.from({ length: 50 }, () => runtime.receive(control, { payload: 1 }));
  assert.deepEqual(queue.sent, []);
  assert.equal(queue.getQueueState().remaining, 1);
  assert.ok((await Promise.all(pending)).every((result) => result.error === null));
  await quiet(queue);
  assert.deepEqual(payloads(queue.sent), [1]);
  assert.equal(queue.getQueueState().queued, 49);
  await runtime.stop(queue);
});

test("a large release runs in portions and can be stopped", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { drainBatch: 4 } });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 20);

  // Commands take effect when they arrive. Their completion is awaited at
  // the end, so that the test does not let event loop turns pass unnoticed.
  const started = runtime.receive(control, { payload: 20 });
  await tick();
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4]);
  assert.deepEqual(lastStatus(queue), { fill: "green", shape: "dot", text: 'msg-queue.status.releasing {"queued":16,"remaining":16}', queued: 16, remaining: 16 });
  await tick();
  assert.deepEqual(payloads(queue.sent), range(1, 8));

  // Arrives while the release is running: it goes to the end of the queue.
  const late = runtime.receive(queue, message(21));
  const stopped = runtime.receive(control, { payload: 0 });
  await ticks(5);
  assert.deepEqual(payloads(queue.sent), range(1, 8), "0 stops a running release");
  assert.equal(queue.getQueueState().queued, 13);
  assert.deepEqual((await late).sent, []);
  assert.equal((await started).error, null);
  assert.equal((await stopped).error, null);

  await command(runtime, control, { payload: 100 });
  await ticks(10);
  assert.deepEqual(payloads(queue.sent), range(1, 21), "everything is sent exactly once and in order");
  assert.equal(queue.getQueueState().remaining, 87);
  await runtime.stop(queue);
});

test("a release interrupted by a restart continues when the flows have started", async (t) => {
  const userDir = tempDir(t);
  const before = createRuntime({ userDir, overrides: { drainBatch: 3 } });
  const queue = before.queue();
  await store(before, queue, 1, 10);
  const started = before.receive(before.control(), { payload: 8 });
  await tick();
  assert.deepEqual(payloads(queue.sent), [1, 2, 3]);
  // Node-RED stops while five messages are still due.
  const stopping = before.stop(queue);
  assert.equal((await started).error, null);
  await stopping;
  await ticks(3);
  assert.equal(queue.sent.length, 3, "a stopped node sends nothing more");

  const after = createRuntime({ userDir, overrides: { drainBatch: 3 } });
  const restarted = after.queue();
  await ticks(3);
  assert.deepEqual(restarted.sent, [], "nothing is sent before the other nodes are running");
  after.flowsStarted();
  await ticks(5);
  assert.deepEqual(payloads(restarted.sent), [4, 5, 6, 7, 8]);
  assert.equal(restarted.getQueueState().queued, 2);
  assert.equal(restarted.getQueueState().remaining, 0);
  // A later deploy of other nodes must not trigger anything.
  after.flowsStarted();
  await ticks(3);
  assert.equal(restarted.sent.length, 5);
  assert.equal(after.events.listenerCount("flows:started"), 0);
  await after.stop(restarted);
});

test("a message that arrives during a running release keeps its place", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { drainBatch: 2 } });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 5);
  const started = runtime.receive(runtime.control(), { payload: 100 });
  await tick();
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  // The queue is not empty yet, so this message must not overtake 3, 4, 5.
  const arrived = runtime.receive(queue, message(6));
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  await ticks(6);
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual((await arrived).sent, [], "it was stored, not passed through");
  assert.equal((await started).error, null);
  assert.equal(queue.getQueueState().remaining, 94);
  await runtime.stop(queue);
});

test("msg.reset empties the queue and stops the release", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 4);

  // reset wins over a payload in the same message.
  await command(runtime, control, { reset: true, payload: 3 });
  assert.deepEqual(queue.sent, []);
  assert.deepEqual(queue.getQueueState().queued, 0);
  assert.deepEqual(lastStatus(queue), { fill: "grey", shape: "ring", text: 'msg-queue.status.holding {"queued":0,"remaining":0}', queued: 0, remaining: 0 });
  assert.equal(lastStatus(control).text, "msg-queue-control.status.reset");

  await command(runtime, control, { payload: 5 });
  await command(runtime, control, { reset: false });
  assert.equal(queue.getQueueState().remaining, 0, "the property counts, not its value");

  await store(runtime, queue, 5, 6);
  await runtime.stop(queue);
  const after = createRuntime({ userDir });
  const restarted = after.queue();
  await command(after, after.control(), { payload: 9 });
  assert.deepEqual(payloads(restarted.sent), [5, 6]);
  await after.stop(restarted);
});

test("messages come back from disk with their types intact", async (t) => {
  const userDir = tempDir(t);
  const before = createRuntime({ userDir });
  const queue = before.queue();
  const original = {
    _msgid: "f00",
    topic: "files/report.pdf",
    payload: Buffer.from([1, 2, 3, 254]),
    when: new Date("2026-12-07T10:00:00Z"),
    lookup: new Map([["k", 1]]),
    count: 3n,
    nothing: undefined,
    nested: { list: [1, { deep: true }] },
  };
  original.nested.root = original;
  assert.equal((await before.receive(queue, original)).error, null);
  assert.deepEqual(queue.warnings, []);
  await before.stop(queue);

  const after = createRuntime({ userDir });
  const restarted = after.queue();
  await command(after, after.control(), { payload: 1 });
  const [out] = restarted.sent;
  assert.notEqual(out, original);
  assert.equal(out._msgid, "f00");
  assert.ok(Buffer.isBuffer(out.payload));
  assert.deepEqual(Array.from(out.payload), [1, 2, 3, 254]);
  assert.ok(out.when instanceof Date);
  assert.equal(out.when.getTime(), original.when.getTime());
  assert.equal(out.lookup.get("k"), 1);
  assert.equal(out.count, 3n);
  assert.ok("nothing" in out);
  assert.equal(out.nested.root, out);
  assert.deepEqual(out.nested.list, [1, { deep: true }]);
  await after.stop(restarted);
});

test("a stored message is a copy: later changes to the original do not reach the queue", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const original = { payload: { value: 1 } };
  await runtime.receive(queue, original);
  original.payload.value = 2;
  await command(runtime, runtime.control(), { payload: 1 });
  assert.deepEqual(queue.sent, [{ payload: { value: 1 } }]);
  await runtime.stop(queue);
});

test("parts that cannot be stored are removed with one warning per kind of message", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  const http = () => ({ payload: { id: 1 }, req: { on() {} }, res: { send() {} } });

  assert.equal((await runtime.receive(queue, http())).error, null);
  assert.equal((await runtime.receive(queue, http())).error, null);
  assert.deepEqual(queue.warnings, ['msg-queue.warn.dropped {"properties":"msg.req, msg.res"}']);
  assert.equal((await runtime.receive(queue, { payload: 1, callback() {} })).error, null);
  assert.equal(queue.warnings.length, 2);

  await command(runtime, control, { payload: 3 });
  assert.deepEqual(queue.sent, [{ payload: { id: 1 } }, { payload: { id: 1 } }, { payload: 1 }]);

  // Passed straight through: nothing is removed.
  await command(runtime, control, { payload: 1 });
  const direct = http();
  const result = await runtime.receive(queue, direct);
  assert.equal(result.sent[0], direct);
  assert.equal(typeof result.sent[0].req.on, "function");
  assert.equal(queue.warnings.length, 2);
  await runtime.stop(queue);
});

test("a stored message that cannot be restored is set aside and the next one is sent", async (t) => {
  const userDir = tempDir(t);
  const directory = registerMsgQueueNode.queueDirectory({ userDir }, "queue-1");
  const journal = new Journal(directory, { fs: fastFs, syncDelay: 0 });
  journal.open();
  journal.enqueue(codec.encode(message(1)).buffer, codec.CODEC_V8);
  journal.enqueue(Buffer.from("this is not a stored message"), codec.CODEC_V8);
  journal.enqueue(codec.encode(message(3)).buffer, 42);
  journal.enqueue(codec.encode(message(4)).buffer, codec.CODEC_V8);
  await new Promise((resolve) => journal.close(resolve));

  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  assert.equal(queue.getQueueState().queued, 4);
  await command(runtime, runtime.control(), { payload: 2 });
  assert.deepEqual(payloads(queue.sent), [1, 4], "unreadable messages do not use up the count");
  assert.equal(queue.errors.length, 2);
  assert.match(queue.errors[0], /^msg-queue\.errors\.undecodable-saved /);
  assert.equal(fs.readFileSync(path.join(directory, "undecodable-2.bin"), "utf8"), "this is not a stored message");
  assert.ok(fs.existsSync(path.join(directory, "undecodable-3.bin")));
  assert.equal(queue.getQueueState().queued, 0);
  await runtime.stop(queue, { removed: true, deleted: true });
  assert.deepEqual(fs.readdirSync(directory).sort(), ["undecodable-2.bin", "undecodable-3.bin"], "set-aside messages are never deleted");
});

test("a message counts as handled once it is on disk", async (t) => {
  const pending = [];
  const delayed = {
    ...fs,
    fsyncSync() {},
    fsync(fd, callback) {
      pending.push(() => callback(null));
    },
  };
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { journalOptions: { fs: delayed, syncDelay: 0 } } });
  const queue = runtime.queue();
  let handled = false;
  const received = runtime.receive(queue, message(1)).then((result) => {
    handled = true;
    return result;
  });
  await ticks(3);
  assert.equal(handled, false, "not reported before the flush has finished");
  assert.equal(queue.getQueueState().queued, 1);
  while (pending.length > 0) {
    pending.shift()();
  }
  assert.equal((await received).error, null);

  // Stopping the node flushes and answers what is still waiting, and only
  // finishes when the flush that was running has released the file.
  const second = runtime.receive(queue, message(2));
  let stopped = false;
  const stopping = runtime.stop(queue).then(() => {
    stopped = true;
  });
  assert.equal((await second).error, null);
  await ticks(3);
  assert.equal(stopped, false);
  while (pending.length > 0) {
    pending.shift()();
  }
  await stopping;
});

test("a message that cannot be written is reported as an error and not lost silently", async (t) => {
  let full = false;
  const disk = {
    ...fastFs,
    writevSync(fd, buffers, position) {
      if (full) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return fs.writevSync(fd, buffers, position);
    },
  };
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 2);

  full = true;
  const result = await runtime.receive(queue, message(3));
  assert.match(result.error.message, /^msg-queue\.errors\.not-stored .*no space left on device/);
  assert.deepEqual(result.sent, []);
  assert.equal(queue.getQueueState().queued, 2);
  assert.equal(queue.errors.length, 1);
  assert.match(queue.errors[0], /^msg-queue\.errors\.storage /);
  assert.deepEqual(lastStatus(queue), { fill: "red", shape: "dot", text: 'msg-queue.status.storage-error {"queued":2,"remaining":0}', queued: 2, remaining: 0 });

  const release = await runtime.receive(control, { payload: 1 });
  assert.match(release.error?.message || "", /no space left on device/);
  const reset = await runtime.receive(control, { reset: true });
  assert.match(reset.error?.message || "", /no space left on device/);
  assert.deepEqual(queue.sent, []);
  assert.equal(queue.getQueueState().remaining, 0);
  assert.equal(queue.getQueueState().queued, 2);
  assert.equal(queue.errors.length, 1, "the same problem is not logged for every message");

  // No orderly shutdown can retry the failed operations on this copy.
  const crashed = path.join(tempDir(t), "crashed");
  copyRunning(userDir, crashed);
  const after = createRuntime({ userDir: crashed });
  const restarted = after.queue();
  assert.equal(restarted.getQueueState().remaining, 0);
  await command(after, after.control(), { payload: 2 });
  assert.deepEqual(payloads(restarted.sent), [1, 2]);
  await after.stop(restarted);

  full = false;
  await store(runtime, queue, 4, 4);
  await command(runtime, control, { payload: 3 });
  assert.deepEqual(payloads(queue.sent), [1, 2, 4]);
  assert.equal(lastStatus(queue).fill, "grey");
  await runtime.stop(queue);
});

for (const segmentBytes of [8 * 1024 * 1024, 100]) {
  test(`a failed removal leaves the oldest record available, segment size ${segmentBytes}`, async (t) => {
    let failRemoval = true;
    let failReset = false;
    let failedAtSegmentStart;
    let removalInSegmentHeader = false;
    const disk = {
      ...fastFs,
      writevSync(fd, buffers, position) {
        if (failReset) {
          throw Object.assign(new Error("no write for reset"), { code: "EIO" });
        }
        // Covers both a state append and the state at the start of a new segment.
        if (buffers.at(-1).toString().includes('"head":2')) {
          if (failRemoval) {
            failedAtSegmentStart = position === 0;
            throw Object.assign(new Error("no write for removal"), { code: "EIO" });
          }
          if (position === 0) {
            removalInSegmentHeader = true;
          } else if (removalInSegmentHeader) {
            throw Object.assign(new Error("no write to repeat a committed removal"), { code: "EIO" });
          }
        }
        return fs.writevSync(fd, buffers, position);
      },
    };
    const userDir = tempDir(t);
    const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, segmentBytes, syncDelay: 0 } } });
    const queue = runtime.queue();
    const observed = [];
    const logError = queue.error;
    queue.error = (text) => {
      observed.push(queue.getQueueState().queued);
      logError(text);
    };
    const control = runtime.control();
    await store(runtime, queue, 1, 2);
    const grant = runtime.receive(control, { payload: 2 });
    // At the small segment size the following removal requires a rotation,
    // even when writing the grant just started a fresh segment.
    await store(runtime, queue, 3, 3);
    assert.equal((await grant).error, null);
    await quiet(queue);
    assert.equal(failedAtSegmentStart, segmentBytes === 100);
    assert.match(queue.errors.at(-1) || "", /no write for removal/);
    assert.deepEqual(observed, [3], "error handlers see the restored FIFO");
    assert.deepEqual(queue.sent, []);
    assert.equal(queue.getQueueState().queued, 3);
    assert.equal(queue.getQueueState().remaining, 2);
    failReset = true;
    const reset = await runtime.receive(control, { reset: true });
    assert.match(reset.error?.message || "", /no write for reset/);
    assert.equal(queue.getQueueState().queued, 3);
    assert.equal(queue.getQueueState().remaining, 2);
    failReset = false;

    const crashed = path.join(tempDir(t), "crashed");
    copyRunning(userDir, crashed);
    const after = createRuntime({ userDir: crashed });
    const restored = after.queue();
    assert.equal(restored.getQueueState().remaining, 2);
    after.flowsStarted();
    await quiet(restored);
    assert.deepEqual(payloads(restored.sent), [1, 2]);
    assert.equal(restored.getQueueState().queued, 1);
    await after.stop(restored);

    failRemoval = false;
    await command(runtime, control, { payload: 2 });
    assert.deepEqual(payloads(queue.sent), [1, 2], "retry starts at the same reader position");
    assert.equal(queue.getQueueState().queued, 1);
    assert.equal(removalInSegmentHeader, segmentBytes === 100);
    await runtime.stop(queue);
  });
}

test("a failed direct pass reports the input and preserves its release credit", async (t) => {
  let full = false;
  const disk = {
    ...fastFs,
    writevSync(fd, buffers, position) {
      if (full) {
        throw Object.assign(new Error("no space for the count"), { code: "ENOSPC" });
      }
      return fs.writevSync(fd, buffers, position);
    },
  };
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue();
  await command(runtime, runtime.control(), { payload: 1 });
  full = true;
  const input = message(1);
  const result = await runtime.receive(queue, input);
  assert.match(result.error?.message || "", /no space for the count/);
  assert.deepEqual(result.sent, []);
  assert.equal(queue.getQueueState().remaining, 1);
  const crashed = path.join(tempDir(t), "crashed");
  copyRunning(userDir, crashed);
  const after = createRuntime({ userDir: crashed });
  const restored = after.queue();
  assert.equal(restored.getQueueState().remaining, 1);
  await after.stop(restored);
  full = false;
  assert.equal((await runtime.receive(queue, input)).sent[0], input);
  assert.equal(queue.getQueueState().remaining, 0);
  await runtime.stop(queue);
});

test("a queue whose storage cannot be opened reports errors instead of dropping messages", async (t) => {
  const base = tempDir(t);
  const blocker = path.join(base, "not-a-directory");
  fs.writeFileSync(blocker, "x");
  const runtime = createRuntime({ userDir: blocker });
  const queue = runtime.queue();
  const control = runtime.control();
  assert.equal(queue.errors.length, 1);
  assert.match(queue.errors[0], /^msg-queue\.errors\.unavailable /);
  assert.deepEqual(lastStatus(queue), { fill: "red", shape: "ring", text: "msg-queue.status.unavailable" });
  assert.equal(queue.getQueueState(), null);

  const stored = await runtime.receive(queue, message(1));
  assert.match(stored.error.message, /^msg-queue\.errors\.unavailable /);
  assert.deepEqual(stored.sent, []);
  const released = await runtime.receive(control, { payload: 1 });
  assert.match(released.error.message, /^msg-queue\.errors\.unavailable /);
  const reset = await runtime.receive(control, { reset: true });
  assert.match(reset.error.message, /^msg-queue\.errors\.unavailable /);
  await runtime.stop(queue);
});

test("data written by a newer version is refused and kept", async (t) => {
  const userDir = tempDir(t);
  const directory = registerMsgQueueNode.queueDirectory({ userDir }, "queue-1");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "000000000001.mqj");
  const content = Buffer.concat([Buffer.from("NRMQJNL", "latin1"), Buffer.from([99]), Buffer.from("future data")]);
  fs.writeFileSync(file, content);

  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  assert.match(queue.errors[0], /format version 99/);
  assert.match((await runtime.receive(queue, message(1))).error.message, /^msg-queue\.errors\.unavailable /);
  await runtime.stop(queue, { removed: true, deleted: true });
  assert.ok(fs.readFileSync(file).equals(content));
});

test("an unclean shutdown is reported, damaged storage is reported as an error", async (t) => {
  const userDir = tempDir(t);
  const before = createRuntime({ userDir });
  const queue = before.queue();
  await store(before, queue, 1, 3);
  await before.stop(queue);
  const file = segmentFiles(queue.directory)[0];

  fs.appendFileSync(file, Buffer.from([0xab, 0x4d, 0x51, 0x0a, 1, 1, 0, 0, 9]));
  const torn = createRuntime({ userDir });
  const afterTorn = torn.queue();
  assert.deepEqual(afterTorn.warnings, ['msg-queue.warn.recovered-torn {"bytes":9}']);
  assert.deepEqual(afterTorn.errors, []);
  assert.equal(afterTorn.getQueueState().queued, 3);
  await torn.stop(afterTorn);

  const content = fs.readFileSync(file);
  const position = content.indexOf(Buffer.from([0xab, 0x4d, 0x51, 0x0a]), 80);
  content[position + 30] ^= 0xff;
  fs.writeFileSync(file, content);
  const damaged = createRuntime({ userDir });
  const afterDamage = damaged.queue();
  assert.equal(afterDamage.errors.length, 1);
  assert.match(afterDamage.errors[0], /^msg-queue\.errors\.recovered-damaged /);
  assert.equal(afterDamage.getQueueState().queued, 2);
  await damaged.stop(afterDamage);
});

test("deleting an empty queue leaves nothing behind", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 1);
  await command(runtime, runtime.control(), { payload: 1 });
  assert.ok(fs.existsSync(queue.directory));
  await runtime.stop(queue, { removed: true, deleted: true });
  assert.equal(fs.existsSync(queue.directory), false);
  assert.deepEqual(queue.warnings, []);
});

test("deleting a queue that still holds messages keeps them and says where", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 2);
  await runtime.stop(queue, { removed: true, deleted: true });
  assert.equal(queue.warnings.length, 1);
  assert.match(queue.warnings[0], /^msg-queue\.warn\.orphaned \{"queued":2,"directory":/);
  assert.ok(queue.warnings[0].includes(JSON.stringify(queue.directory).slice(1, -1)));

  // Restoring the node (undo, or importing the same flow) brings them back.
  const restored = runtime.queue();
  assert.equal(restored.getQueueState().queued, 2);
  await runtime.stop(restored);
});

test("disabling a queue keeps its messages and its release count without a warning", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 2);
  // Node-RED also reports a disabled node as removed; it stays in the flow configuration.
  await runtime.stop(queue, { removed: true });
  assert.deepEqual(queue.warnings, []);
  assert.ok(fs.existsSync(queue.directory));

  const empty = runtime.queue("queue-2");
  await command(runtime, runtime.control("queue-2", "control-2"), { payload: 7 });
  await runtime.stop(empty, { removed: true });
  assert.ok(fs.existsSync(empty.directory), "a waiting release count is worth keeping");
  const enabled = runtime.queue("queue-2");
  assert.equal(enabled.getQueueState().remaining, 7);
  await runtime.stop(enabled);
});

test("a redeploy keeps the queue directory of an empty queue", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  await runtime.stop(queue);
  assert.ok(fs.existsSync(queue.directory));
});

test("the status is published at most once per interval and ends with the final value", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { statusInterval: 30 } });
  const queue = runtime.queue();
  assert.equal(queue.statuses.length, 1);
  for (let i = 1; i <= 50; i += 1) {
    await runtime.receive(queue, message(i));
  }
  t.mock.timers.tick(29);
  assert.equal(queue.statuses.length, 1, "the initial status covers the first interval");
  t.mock.timers.tick(1);
  assert.equal(queue.statuses.length, 2);
  assert.deepEqual(lastStatus(queue), { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":50,"remaining":0}', queued: 50, remaining: 0 });
  t.mock.timers.tick(60);
  assert.equal(queue.statuses.length, 2, "an unchanged status is not repeated");
  await runtime.receive(queue, message(51)); // Starts a new interval.
  await runtime.receive(queue, message(52)); // This status is pending at close.
  assert.equal(queue.statuses.length, 3);
  await runtime.stop(queue);
  t.mock.timers.tick(60);
  assert.equal(queue.statuses.length, 3, "a stopped node publishes nothing");
});

test("the status is published again when the flows have started, for status nodes", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 2);
  await runtime.stop(queue);

  const after = createRuntime({ userDir });
  const restarted = after.queue();
  const expected = { fill: "blue", shape: "dot", text: 'msg-queue.status.holding {"queued":2,"remaining":0}', queued: 2, remaining: 0 };
  assert.deepEqual(restarted.statuses, [expected]);
  after.flowsStarted();
  assert.deepEqual(restarted.statuses, [expected, expected]);
  // Only once: later deploys of other nodes do not repeat it.
  after.flowsStarted();
  assert.equal(restarted.statuses.length, 2);
  assert.equal(after.events.listenerCount("flows:started"), 0);
  await after.stop(restarted);
});

test("the status carries its numbers for status nodes", async (t) => {
  const userDir = tempDir(t);
  let full = false;
  const disk = {
    ...fastFs,
    writevSync(...args) {
      if (full) {
        throw Object.assign(new Error("simulated write error"), { code: "EIO" });
      }
      return fs.writevSync(...args);
    },
  };
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue();
  const control = runtime.control();
  // Texts that do not show the numbers must not hide a change.
  runtime.RED._ = (key) => key;
  const numbers = () => [lastStatus(queue).queued, lastStatus(queue).remaining];
  assert.deepEqual(numbers(), [0, 0]);
  await store(runtime, queue, 1, 3);
  assert.deepEqual(numbers(), [3, 0]);
  await command(runtime, control, { payload: 5 });
  assert.deepEqual(numbers(), [0, 2]);
  await command(runtime, control, { payload: 0 });
  await store(runtime, queue, 4, 5);

  // The text of a storage error names only one of the numbers.
  full = true;
  assert.ok((await runtime.receive(queue, message(6))).error);
  assert.match(lastStatus(queue).text, /storage-error/);
  assert.deepEqual(numbers(), [2, 0]);
  full = false;
  await runtime.stop(queue);
  await runtime.stop(control);

  const blocked = path.join(tempDir(t), "not-a-directory");
  fs.writeFileSync(blocked, "x");
  const unavailable = createRuntime({ userDir: blocked }).queue();
  assert.equal("queued" in lastStatus(unavailable), false, "nobody knows what is stored");
  assert.equal("remaining" in lastStatus(unavailable), false);
});

test("a queue says where it stores its messages, and the directory says whose it is", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue("queue-1", { name: "Orders", z: "tab-1" });
  const file = path.join(queue.directory, "queue.json");
  const owner = () => JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(queue.logs, [`msg-queue.log.opened ${JSON.stringify({ directory: queue.directory })}`]);
  assert.deepEqual(owner(), { id: "queue-1", name: "Orders", flow: "tab-1" });
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  await store(runtime, queue, 1, 2);
  await runtime.stop(queue);

  // Written only when something changed.
  const old = new Date(2020, 1, 1);
  fs.utimesSync(file, old, old);
  const same = runtime.queue("queue-1", { name: "Orders", z: "tab-1" });
  assert.equal(fs.statSync(file).mtimeMs, old.getTime());
  assert.deepEqual(same.logs, [`msg-queue.log.restored ${JSON.stringify({ queued: 2, remaining: 0, directory: same.directory })}`]);
  await runtime.stop(same);
  const renamed = runtime.queue("queue-1", { name: "Jobs", z: "tab-2" });
  assert.deepEqual(owner(), { id: "queue-1", name: "Jobs", flow: "tab-2" });

  // A deleted queue with messages can still be identified.
  await runtime.stop(renamed, { removed: true, deleted: true });
  assert.deepEqual(owner(), { id: "queue-1", name: "Jobs", flow: "tab-2" });
});

test("a queue works without the file that names its owner", async (t) => {
  const userDir = tempDir(t);
  const disk = {
    ...fastFs,
    writeFileSync(file, ...args) {
      if (path.basename(file) === "queue.json") {
        throw Object.assign(new Error("simulated"), { code: "EIO" });
      }
      fs.writeFileSync(file, ...args);
    },
  };
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 1);
  assert.deepEqual(queue.errors, []);
  await runtime.stop(queue);
});

test("stopping a queue before the flows have started leaves no listener behind", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  assert.equal(runtime.events.listenerCount("flows:started"), 1);
  await runtime.stop(queue);
  assert.equal(runtime.events.listenerCount("flows:started"), 0);
});

test("any number of nodes shares one listener per node type", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queues = range(1, 12).map((i) => runtime.queue(`queue-${i}`));
  const controls = range(1, 12).map((i) => runtime.control(`queue-${i}`, `control-${i}`));
  const orphan = runtime.control("no-such-node", "control-orphan");
  // More than ten make Node.js print a warning about a memory leak.
  assert.equal(runtime.events.listenerCount("flows:started"), 2);

  await runtime.stop(controls[0]);
  await runtime.stop(queues[0]);
  runtime.flowsStarted();
  for (const queue of queues.slice(1)) {
    assert.equal(queue.statuses.length, 2, "every running queue publishes its status again");
  }
  assert.equal(queues[0].statuses.length, 1, "a stopped queue is not called any more");
  assert.equal(lastStatus(orphan).text, "msg-queue-control.status.no-queue");
  assert.equal(runtime.events.listenerCount("flows:started"), 1, "queues only wait for the first start");

  // Nodes that a later deploy adds are served as well.
  const added = runtime.queue("queue-added");
  assert.equal(runtime.events.listenerCount("flows:started"), 2);
  runtime.flowsStarted();
  assert.equal(added.statuses.length, 2);
  assert.equal(queues[1].statuses.length, 2);

  for (const node of [...controls.slice(1), orphan, ...queues.slice(1), added]) {
    await runtime.stop(node);
  }
  assert.equal(runtime.events.listenerCount("flows:started"), 0);
});

test("a queue that is being stopped says so to late messages and commands", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 2);
  await runtime.stop(queue);
  const stopping = /^msg-queue\.errors\.stopping$/;
  assert.throws(() => queue.setReleaseCount(1, () => {}), { message: stopping });
  assert.throws(() => queue.resetQueue(() => {}), { message: stopping });
  const late = await runtime.receive(queue, message(3));
  assert.match(late.error.message, stopping);
  assert.deepEqual(late.sent, []);
  assert.deepEqual(queue.errors, [], "a late message is not a storage error");
  await runtime.stop(control);

  const after = createRuntime({ userDir });
  const restarted = after.queue();
  assert.equal(restarted.getQueueState().queued, 2);
  await after.stop(restarted);
});

test("only the owner can read what a queue stores", { skip: process.platform === "win32" }, async (t) => {
  const mode = (file) => (fs.statSync(file).mode & 0o777).toString(8);
  // A permissive umask, so that the modes come from the package.
  const umask = process.umask(0o000);
  t.after(() => process.umask(umask));
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: fastFs, syncDelay: 0, segmentBytes: 200 } } });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 6);
  const files = segmentFiles(queue.directory);
  assert.ok(files.length > 1, "later segments are covered too");
  for (const file of files) {
    assert.equal(mode(file), "600", file);
  }
  assert.equal(mode(queue.directory), "700");
  assert.equal(mode(path.dirname(queue.directory)), "700");
  await runtime.stop(queue);

  // Raw data of a message that cannot be restored is just as private.
  const journal = new Journal(queue.directory, { fs: fastFs, syncDelay: 0 });
  journal.open();
  journal.clear();
  journal.enqueue(Buffer.from("not a message"), codec.CODEC_V8);
  await new Promise((resolve) => journal.close(resolve));
  const after = createRuntime({ userDir });
  const restarted = after.queue();
  const control = after.control();
  await command(after, control, { payload: 1 });
  const saved = fs.readdirSync(queue.directory).filter((name) => name.startsWith("undecodable-"));
  assert.equal(saved.length, 1);
  assert.equal(mode(path.join(queue.directory, saved[0])), "600");
  await after.stop(restarted);
  await after.stop(control);
});

test("access rights that an administrator gave a queue directory are kept", { skip: process.platform === "win32" }, async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await runtime.stop(queue);
  fs.chmodSync(queue.directory, 0o750);
  const restarted = runtime.queue();
  assert.equal(fs.statSync(queue.directory).mode & 0o777, 0o750);
  await runtime.stop(restarted);
});

test("only whole numbers of 0 or more are accepted as a count", () => {
  assert.equal(parseCount(0), 0);
  assert.equal(parseCount(3), 3);
  assert.equal(parseCount(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(parseCount("7"), 7);
  assert.equal(parseCount("008"), 8);
  for (const value of [-1, 1.5, NaN, Infinity, -Infinity, 2 ** 53, "", " ", "abc", "1e3", "0x10", "-2", "1.0", "3 4", null, undefined, true, false, {}, [], [3], new Date(), 5n]) {
    assert.equal(parseCount(value), null, `rejected: ${String(value)}`);
  }
});

test("an invalid count is an error and leaves the queue as it is", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const control = runtime.control();
  await store(runtime, queue, 1, 2);
  await command(runtime, control, { payload: 5 });
  assert.equal(queue.getQueueState().remaining, 3);

  for (const payload of [-1, 2.5, "abc", " 8 ", "8\n", "\t8", null, undefined, true, { count: 1 }, "x".repeat(100)]) {
    const result = await runtime.receive(control, { payload });
    assert.match(result.error.message, /^msg-queue-control\.errors\.invalid-payload /);
    assert.ok(result.error.message.length < 150, "long payloads are not echoed in full");
  }
  assert.equal(queue.getQueueState().remaining, 3);
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  assert.equal(lastStatus(control).text, 'msg-queue-control.status.count {"count":5}');
  await runtime.stop(queue);
});

test("a count given as text is accepted", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 3);
  await command(runtime, runtime.control(), { payload: "2" });
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  await runtime.stop(queue);
});

test("a fixed number in the control node replaces the content of the message", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const fixed = runtime.control("queue-1", "control-fixed", { countType: "num", count: "2" });
  await store(runtime, queue, 1, 7);

  // Any message is the command, also a processed one that comes back.
  await command(runtime, fixed, { payload: "not a number" });
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  assert.equal(lastStatus(fixed).text, 'msg-queue-control.status.count {"count":2}');
  await command(runtime, fixed, { payload: 5, reset: true });
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4]);
  assert.equal(queue.getQueueState().queued, 3, "msg.reset of a processed message does not empty the queue");

  // It replaces the rest of an earlier number, like any other command.
  const stop = runtime.control("queue-1", "control-stop", { countType: "num", count: 0 });
  queue.setReleaseCount(2);
  await command(runtime, stop, {});
  assert.equal(queue.getQueueState().queued, 3);
  assert.equal(queue.getQueueState().remaining, 0);
  await runtime.stop(queue);
});

test("without the setting, as in flows of earlier versions, the message decides", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 4);
  for (const [id, config] of [["old", {}], ["new", { countType: "payload", count: "3" }]]) {
    const control = runtime.control("queue-1", id, config);
    await command(runtime, control, { payload: 1 });
  }
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  await command(runtime, runtime.RED.nodes.getNode("new"), { reset: true });
  assert.equal(queue.getQueueState().queued, 0);
  await runtime.stop(queue);
});

test("a control node can add to the remaining number", async (t) => {
  const userDir = tempDir(t);
  let runtime = createRuntime({ userDir });
  let queue = runtime.queue();
  const next = runtime.control("queue-1", "control-next", { countType: "num", count: "1", mode: "add" });
  const more = runtime.control("queue-1", "control-more", { countType: "payload", mode: "add" });
  const set = runtime.control("queue-1", "control-set", { countType: "payload", mode: "set" });

  // Three workers ask for work while the queue is empty: none is forgotten.
  for (let i = 0; i < 3; i += 1) {
    await command(runtime, next, { payload: "finished", reset: true });
  }
  assert.deepEqual(queue.getQueueState(), { ...queue.getQueueState(), queued: 0, remaining: 3 });
  assert.equal(lastStatus(next).text, 'msg-queue-control.status.more {"count":1}');
  await command(runtime, more, { payload: "2" });
  assert.equal(queue.getQueueState().remaining, 5);
  await command(runtime, more, { payload: 0 });
  assert.equal(queue.getQueueState().remaining, 5, "0 adds nothing and does not stop");
  await command(runtime, set, { payload: 4 });
  assert.equal(queue.getQueueState().remaining, 4, "the other mode still replaces");

  // The sum survives a restart and is used up by stored and new messages.
  await runtime.stop(queue);
  runtime = createRuntime({ userDir });
  queue = runtime.queue();
  const again = runtime.control("queue-1", "control-next", { countType: "num", count: "1", mode: "add" });
  await command(runtime, again, {});
  for (let i = 1; i <= 7; i += 1) {
    await runtime.receive(queue, { payload: i });
  }
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4, 5]);
  await command(runtime, again, {});
  await command(runtime, again, {});
  await quiet(queue);
  assert.deepEqual(payloads(queue.sent), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(queue.getQueueState().remaining, 0);

  // Adding also follows the rules for numbers and for msg.reset.
  const adding = runtime.control("queue-1", "control-more", { countType: "payload", mode: "add" });
  assert.match((await runtime.receive(adding, { payload: -1 })).error.message, /invalid-payload/);
  await command(runtime, adding, { payload: 3 });
  await command(runtime, adding, { reset: true });
  assert.equal(queue.getQueueState().remaining, 0);
  await runtime.stop(queue);
  assert.match((await runtime.receive(adding, { payload: 1 })).error.message, /no-queue/);
});

test("a queue without storage rejects an addition", async (t) => {
  const userDir = path.join(tempDir(t), "file");
  fs.writeFileSync(userDir, "not a directory");
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  const next = runtime.control("queue-1", "control-next", { countType: "num", count: "1", mode: "add" });
  assert.match((await runtime.receive(next, {})).error.message, /errors\.unavailable/);
  await runtime.stop(queue);
});

test("adding to the largest number keeps the queue open", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  await command(runtime, runtime.control("queue-1", "control-open"), { payload: Number.MAX_SAFE_INTEGER });
  const next = runtime.control("queue-1", "control-next", { countType: "num", count: String(Number.MAX_SAFE_INTEGER), mode: "add" });
  await command(runtime, next, {});
  assert.equal(queue.getQueueState().remaining, Number.MAX_SAFE_INTEGER);
  await runtime.stop(queue);
});

test("an addition that cannot be recorded is an error and changes nothing", async (t) => {
  const disk = { ...fastFs };
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue();
  await command(runtime, runtime.control(), { payload: 2 });
  const next = runtime.control("queue-1", "control-next", { countType: "num", count: "1", mode: "add" });
  const { writevSync } = disk;
  disk.writevSync = () => {
    throw Object.assign(new Error("simulated"), { code: "EIO" });
  };
  assert.match((await runtime.receive(next, {})).error.message, /errors\.storage/);
  assert.equal(queue.getQueueState().remaining, 2);
  disk.writevSync = writevSync;
  await command(runtime, next, {});
  assert.equal(queue.getQueueState().remaining, 3);
  await runtime.stop(queue);
});

test("a file system that cannot flush directories is worth one warning", { skip: process.platform === "win32" }, async (t) => {
  const disk = {
    ...fastFs,
    fsyncSync(fd) {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("EINVAL: simulated"), { code: "EINVAL" });
      }
    },
  };
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { journalOptions: { fs: disk, syncDelay: 0, segmentBytes: 200 } } });
  const queue = runtime.queue();
  for (let i = 1; i <= 5; i += 1) {
    assert.equal((await runtime.receive(queue, { payload: "x".repeat(200) })).error, null);
  }
  assert.deepEqual(queue.errors, []);
  assert.equal(queue.warnings.length, 1);
  assert.match(queue.warnings[0], /^msg-queue\.warn\.directory-sync .*EINVAL/);
  await runtime.stop(queue);
});

test("an unusable fixed number is an error and leaves the queue as it is", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 2);
  for (const count of ["", undefined, "-1", "1.5", "${MISSING}"]) {
    const control = runtime.control("queue-1", "control-1", { countType: "num", count });
    const result = await runtime.receive(control, { payload: 1 });
    assert.match(result.error.message, /^msg-queue-control\.errors\.invalid-count /);
  }
  assert.equal(queue.getQueueState().queued, 2);
  assert.equal(queue.getQueueState().remaining, 0);
  await runtime.stop(queue);
});

test("a control node without a usable queue reports an error", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const queue = runtime.queue();
  const unset = runtime.control("", "control-unset");
  const missing = runtime.control("no-such-node", "control-missing");
  const wrongType = runtime.control("control-unset", "control-wrong");
  const good = runtime.control("queue-1", "control-good");

  for (const control of [unset, missing, wrongType]) {
    const result = await runtime.receive(control, { payload: 1 });
    assert.equal(result.error.message, "msg-queue-control.errors.no-queue");
    assert.deepEqual(lastStatus(control), { fill: "red", shape: "ring", text: "msg-queue-control.status.no-queue" });
  }

  // Shown right after a deploy, before the first command arrives.
  const fresh = runtime.control("no-such-node", "control-fresh");
  assert.deepEqual(fresh.statuses, []);
  runtime.flowsStarted();
  assert.deepEqual(lastStatus(fresh), { fill: "red", shape: "ring", text: "msg-queue-control.status.no-queue" });
  assert.deepEqual(good.statuses, [], "a control node with a queue shows no status until it is used");

  // The queue is disabled and enabled again.
  await runtime.stop(queue, { removed: true });
  runtime.flowsStarted();
  assert.equal(lastStatus(good).text, "msg-queue-control.status.no-queue");
  assert.equal((await runtime.receive(good, { payload: 1 })).error.message, "msg-queue-control.errors.no-queue");
  const enabled = runtime.queue();
  runtime.flowsStarted();
  assert.deepEqual(lastStatus(good), {});
  await command(runtime, good, { payload: 1 });

  for (const control of [unset, missing, wrongType, fresh, good]) {
    await runtime.stop(control);
  }
  assert.equal(runtime.events.listenerCount("flows:started"), 0);
  await runtime.stop(enabled);
});

test("the control node reports a command as handled once the queue has stored it", async (t) => {
  const pending = [];
  const delayed = {
    ...fs,
    fsyncSync() {},
    fsync(fd, callback) {
      pending.push(() => callback(null));
    },
  };
  const runtime = createRuntime({ userDir: tempDir(t), overrides: { journalOptions: { fs: delayed, syncDelay: 0 } } });
  const queue = runtime.queue();
  let handled = false;
  const sent = runtime.receive(runtime.control(), { payload: 4 }).then((result) => {
    handled = true;
    return result;
  });
  await ticks(3);
  assert.equal(handled, false);
  assert.equal(queue.getQueueState().remaining, 4, "the count applies at once");
  while (pending.length > 0) {
    pending.shift()();
  }
  assert.equal((await sent).error, null);
  const stopping = runtime.stop(queue);
  while (pending.length > 0) {
    pending.shift()();
  }
  await stopping;
});

test("the queue directory follows the user directory and the msgQueueDir setting", () => {
  const { queueDirectory } = registerMsgQueueNode;
  const userDir = path.resolve("/data/node-red");
  const files = ["a1b2c3d4e5f60718", "5f3c1a9b.e21d4-8a7b6c5d.4e3f2", "CON", "long".repeat(200), ".",
    "\uD800", "\uFFFD"].map((id) => queueDirectory({ userDir }, id));
  assert.equal(new Set(files).size, files.length);
  for (const file of files) {
    assert.equal(path.dirname(file), path.join(userDir, "msg-queue"));
    assert.match(path.basename(file), /^~[a-f0-9]{64}$/);
  }
  const name = path.basename(queueDirectory({ userDir }, "n1"));
  assert.equal(queueDirectory({ userDir, msgQueueDir: "queues" }, "n1"), path.join(userDir, "queues", name));
  assert.equal(queueDirectory({ userDir, msgQueueDir: "  " }, "n1"), path.join(userDir, "msg-queue", name));
  const absolute = path.resolve("/mnt/ssd/queues");
  assert.equal(queueDirectory({ userDir, msgQueueDir: absolute }, "n1"), path.join(absolute, name));
  // An id never escapes the base directory.
  for (const id of ["../../etc", "..", ".", "a/b", "a\\b", "", "x:y*z"]) {
    const dir = queueDirectory({ userDir }, id);
    assert.equal(path.dirname(dir), path.join(userDir, "msg-queue"), `id ${JSON.stringify(id)}`);
    assert.ok(!["", ".", ".."].includes(path.basename(dir)));
  }
});

test("a queue with real disk flushes and the default flush timing works end to end", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir, overrides: { journalOptions: {} } });
  const queue = runtime.queue();
  await store(runtime, queue, 1, 3);
  await command(runtime, runtime.control(), { payload: 2 });
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  await runtime.stop(queue);
  const after = createRuntime({ userDir, overrides: { journalOptions: {} } });
  const restarted = after.queue();
  await command(after, after.control(), { payload: 2 });
  assert.deepEqual(payloads(restarted.sent), [3]);
  assert.equal(restarted.getQueueState().remaining, 1);
  await after.stop(restarted);
});
