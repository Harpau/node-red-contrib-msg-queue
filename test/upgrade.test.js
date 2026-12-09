"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { createRuntime, quiet, tempDir } = require("./support");

test("a queue from ebf679f keeps its backlog and release count across an upgrade", async (t) => {
  const userDir = tempDir(t);
  const id = "12345";
  const oldDir = path.join(userDir, "msg-queue", id);
  fs.mkdirSync(oldDir, { recursive: true });
  // Produced by the v1 Journal and codec from ebf679f with two queued
  // messages and a checkpoint setting remaining to 1.
  fs.copyFileSync(path.join(__dirname, "fixtures", "journal-v1.mqj"), path.join(oldDir, "000000000001.mqj"));
  const runtime = createRuntime({ userDir });
  if (fs.existsSync(oldDir + ".")) {
    // On volumes which discard trailing dots, even this numeric legacy
    // name has another possible owner. Follow the documented manual move.
    const blocked = runtime.queue(id);
    assert.equal(blocked.getQueueState(), null);
    await runtime.stop(blocked);
    fs.renameSync(oldDir, blocked.directory);
  }
  const queue = runtime.queue(id);
  assert.equal(queue.getQueueState().queued, 2);
  assert.equal(queue.getQueueState().remaining, 1);
  runtime.flowsStarted();
  await quiet(queue);
  assert.deepEqual(queue.sent, [{ _msgid: "old1", payload: "v1 A" }]);
  const error = Object.assign(new Error("storage"), { code: "EIO", syscall: "write" });
  assert.equal((await runtime.receive(queue, { _msgid: "new", payload: error })).error, null);
  await runtime.stop(queue);

  const restarted = createRuntime({ userDir });
  const restored = restarted.queue(id);
  assert.equal(restored.getQueueState().remaining, 0);
  assert.equal((await restarted.receive(restarted.control(id), { payload: 2 })).error, null);
  await quiet(restored);
  assert.deepEqual(restored.sent.map((msg) => msg._msgid), ["old2", "new"]);
  assert.equal(restored.sent[0].payload, "v1 B");
  const storedError = restored.sent[1].payload;
  assert.ok(storedError instanceof Error);
  assert.deepEqual([storedError.message, storedError.code, storedError.syscall], ["storage", "EIO", "write"]);
  await restarted.stop(restored);
});

test("a 9 MiB message survives a restart with the default segment size", async (t) => {
  const userDir = tempDir(t);
  const payload = Buffer.alloc(9 * 1024 * 1024, 0x7b);
  payload[0] = 0x31;
  payload[payload.length - 1] = 0x63;
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  assert.equal((await runtime.receive(queue, { payload })).error, null);
  await runtime.stop(queue);

  const restarted = createRuntime({ userDir });
  const restored = restarted.queue();
  assert.equal((await restarted.receive(restarted.control(), { payload: 1 })).error, null);
  await quiet(restored);
  assert.equal(restored.sent.length, 1);
  assert.ok(Buffer.isBuffer(restored.sent[0].payload));
  assert.ok(restored.sent[0].payload.equals(payload));
  await restarted.stop(restored);
});
