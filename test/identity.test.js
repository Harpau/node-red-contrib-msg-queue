"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { createRuntime, fastFs, quiet, tempDir } = require("./support");

const OLD_SEGMENT = fs.readFileSync(path.join(__dirname, "fixtures", "journal-v1.mqj"));
const SEGMENT_NAME = "000000000001.mqj";

function oldQueue(userDir, name) {
  const directory = path.join(userDir, "msg-queue", name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, SEGMENT_NAME), OLD_SEGMENT);
  return directory;
}

test("imported IDs have independent storage across a redeploy", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const ids = ["linie A", "linie_A", "Linie_A", "LINIE A", "LINE", "line"];
  const directories = new Set();
  for (const id of ids) {
    const queue = runtime.queue(id);
    assert.ok(queue.getQueueState());
    directories.add(queue.directory.toLowerCase());
    assert.equal((await runtime.receive(queue, { payload: id })).error, null);
    await runtime.stop(queue);
  }
  assert.equal(directories.size, ids.length);
  for (const id of ids) {
    const queue = runtime.queue(id);
    assert.equal(queue.getQueueState().queued, 1);
    const command = await runtime.receive(runtime.control(id), { payload: 1 });
    assert.equal(command.error, null);
    await quiet(queue);
    assert.deepEqual(queue.sent.map((msg) => msg.payload), [id]);
    await runtime.stop(queue);
  }
});

test("an unambiguous original journal is reused", async (t) => {
  const userDir = tempDir(t);
  const old = oldQueue(userDir, "1234");
  // A filesystem which folds trailing dots could also have written this
  // directory for "1234.". Exercise the case-sensitive case on every OS.
  const disk = {
    ...fastFs,
    statSync(file, options) {
      return file === old + "." ? undefined : fs.statSync(file, options);
    },
  };
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue("1234");
  assert.equal(queue.directory, old);
  assert.equal(queue.getQueueState().queued, 2);
  assert.equal((await runtime.receive(runtime.control("1234"), { payload: 2 })).error, null);
  await quiet(queue);
  assert.deepEqual(queue.sent.map((msg) => msg.payload), ["v1 A", "v1 B"]);
  await runtime.stop(queue);
});

test("an ambiguous original directory is left intact even with only one configured ID", async (t) => {
  const userDir = tempDir(t);
  const old = oldQueue(userDir, "linie_A");
  const runtime = createRuntime({ userDir });
  for (const id of ["linie A", "linie_A"]) {
    const queue = runtime.queue(id);
    assert.equal(queue.getQueueState(), null);
    assert.match(queue.errors.join(" "), /ambiguous-directory/);
    const input = await runtime.receive(queue, { payload: id });
    assert.ok(input.error);
    assert.deepEqual(fs.readdirSync(old), [SEGMENT_NAME]);
    assert.deepEqual(fs.readFileSync(path.join(old, SEGMENT_NAME)), OLD_SEGMENT);
    assert.equal(fs.existsSync(queue.directory), false);
    await runtime.stop(queue);
  }

  // After verifying the owner an operator can move the whole old directory
  // offline to the path reported for that node. The other queue starts empty.
  const { queueDirectory } = require("../nodes/msg-queue");
  fs.renameSync(old, queueDirectory({ userDir }, "linie A"));
  const owner = runtime.queue("linie A");
  const other = runtime.queue("linie_A");
  assert.equal(owner.getQueueState().queued, 2);
  assert.equal(other.getQueueState().queued, 0);
  await runtime.stop(owner);
  await runtime.stop(other);
});

test("coexisting original and new journals are both preserved for attribution", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const first = runtime.queue("1234");
  assert.equal((await runtime.receive(first, { payload: "new" })).error, null);
  const current = first.directory;
  await runtime.stop(first);
  const before = fs.readFileSync(path.join(current, SEGMENT_NAME));
  const old = oldQueue(userDir, "1234");

  const conflict = runtime.queue("1234");
  assert.equal(conflict.getQueueState(), null);
  assert.match(conflict.errors.join(" "), /ambiguous-directory/);
  assert.deepEqual(fs.readFileSync(path.join(current, SEGMENT_NAME)), before);
  assert.deepEqual(fs.readFileSync(path.join(old, SEGMENT_NAME)), OLD_SEGMENT);
  await runtime.stop(conflict);
});

test("case-folded aliases of an original directory need manual attribution", async (t) => {
  const userDir = tempDir(t);
  const old = oldQueue(userDir, "Line");
  const disk = {
    ...fastFs,
    statSync(file, options) {
      return fs.statSync(file.toLowerCase() === old.toLowerCase() ? old : file, options);
    },
  };
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk, syncDelay: 0 } } });
  const queue = runtime.queue("Line");
  assert.equal(queue.getQueueState(), null);
  assert.match(queue.errors.join(" "), /ambiguous-directory/);
  assert.deepEqual(fs.readFileSync(path.join(old, SEGMENT_NAME)), OLD_SEGMENT);
  await runtime.stop(queue);
});

test("deletion discards an unused release count and preserves unrelated files", async (t) => {
  for (const keepFile of [false, true]) {
    const runtime = createRuntime({ userDir: tempDir(t) });
    const queue = runtime.queue();
    assert.equal((await runtime.receive(runtime.control(), { payload: 2 })).error, null);
    if (keepFile) fs.writeFileSync(path.join(queue.directory, "undecodable-4.bin"), "diagnostic");
    await runtime.stop(queue, { removed: true, deleted: true });
    if (keepFile) {
      assert.deepEqual(fs.readdirSync(queue.directory), ["undecodable-4.bin"]);
    } else {
      assert.equal(fs.existsSync(queue.directory), false);
    }
  }
});

test("deleting an outer subflow instance orphans only its own stored queue", async (t) => {
  const runtime = createRuntime({ userDir: tempDir(t) });
  const members = [
    { id: "q", type: "msg-queue", z: "inner" },
    { id: "i", type: "subflow:inner", z: "outer" },
    { id: "a", type: "subflow:outer", z: "tab" },
    { id: "b", type: "subflow:outer", z: "tab" },
  ];
  runtime.RED.nodes.eachNode = (visit) => members.forEach(visit);
  const queues = ["a", "b"].map((id) => {
    const outer = { subflowDef: { id: "outer" }, subflowInstance: { id, type: "subflow:outer" } };
    const inner = { subflowDef: { id: "inner" }, subflowInstance: { id: id + "-i", _alias: "i", type: "subflow:inner" }, parent: outer };
    return runtime.queue(id + "-i-q", { z: id + "-i", _alias: "q", _flow: inner });
  });
  for (const queue of queues) assert.equal((await runtime.receive(queue, { payload: queue.id })).error, null);
  members.splice(members.findIndex((member) => member.id === "a"), 1);
  // Node-RED closes internal nodes without the "removed" flag, even when
  // their containing instance was deleted.
  for (const queue of queues) await runtime.stop(queue);
  assert.equal(queues[0].warnings.length, 1);
  assert.ok(queues[0].warnings[0].includes(JSON.stringify(queues[0].directory).slice(1, -1)));
  assert.deepEqual(queues[1].warnings, []);
  for (const queue of queues) assert.ok(fs.existsSync(queue.directory));
});
