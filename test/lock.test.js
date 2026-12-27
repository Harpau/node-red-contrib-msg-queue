"use strict";

// Two Node-RED processes on the same queue directory. The other process is
// a real one: what matters is what the system says about it.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { Journal } = require("../lib/journal");
const { queueDirectory } = require("../lib/queue-directory");
const { copyRunning, createRuntime, fastFs, lastStatus, payloads, quiet, segmentFiles, tempDir } = require("./support");

const IN_USE = { code: "ERR_MSG_QUEUE_IN_USE" };
// The systems without a way to see whether a lock is still held.
const skip = !["darwin", "linux", "freebsd", "openbsd", "win32"].includes(process.platform);

const HOLDER = `
  const { Journal } = require(${JSON.stringify(require.resolve("../lib/journal"))});
  const journal = new Journal(process.argv[1]);
  journal.open();
  journal.enqueue(Buffer.from("from the other process"));
  process.stdout.write("open");
  process.stdin.once("data", () => journal.close(() => process.exit()));
`;

/** Another process that opens the queue directory and keeps it. */
async function otherProcess(t, dir) {
  const child = spawn(process.execPath, ["-e", HOLDER, dir], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await exited;
  });
  const [started] = await Promise.race([once(child.stdout, "data"), exited]);
  assert.equal(String(started), "open");
  return {
    pid: child.pid,
    async stop() {
      child.stdin.write("stop");
      await exited;
    },
    async kill() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

function open(dir) {
  const journal = new Journal(dir, { fs: fastFs, syncDelay: 0 });
  journal.open();
  return journal;
}

function close(journal) {
  return new Promise((resolve) => {
    journal.close(resolve);
  });
}

for (const end of ["stop", "kill"]) {
  test(`a queue that another process has open is refused until that process ends (${end})`, { skip }, async (t) => {
    const dir = tempDir(t);
    const other = await otherProcess(t, dir);
    const files = segmentFiles(dir);
    const before = files.map((file) => fs.readFileSync(file));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      assert.throws(() => open(dir), process.platform === "win32" ? IN_USE : { ...IN_USE, pid: other.pid });
    }
    assert.deepEqual(segmentFiles(dir), files);
    assert.deepEqual(files.map((file) => fs.readFileSync(file)), before, "the refused process changes nothing");

    await other[end]();
    const journal = open(dir);
    assert.equal(journal.length, 1);
    await close(journal);
    assert.equal(fs.existsSync(path.join(dir, "lock")), false, "a closed queue leaves no lock");
  });
}

test("a lock without a living owner never keeps a queue closed", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "lock");
  const leftovers = [
    "",
    "torn by a power failure {",
    "null",
    // After a restart of the machine the process ID belongs to another
    // program, in a container often to Node-RED itself.
    JSON.stringify({ pid: process.ppid, started: "another-boot/4711" }),
    JSON.stringify({ pid: process.pid, started: "another-boot/4711" }),
    JSON.stringify({ pid: 2 ** 22 + 1, started: "another-boot/4711" }),
    JSON.stringify({ pid: "../self", started: "another-boot/4711" }),
  ];
  for (const text of leftovers) {
    fs.writeFileSync(file, text);
    const journal = open(dir);
    assert.ok(journal.isOpen, text);
    await close(journal);
    assert.equal(fs.existsSync(file), false);
  }
});

test("the same process cannot open a queue twice, but can open it again", { skip }, async (t) => {
  const dir = tempDir(t);
  const first = open(dir);
  assert.throws(() => open(dir), { ...IN_USE });
  first.enqueue(Buffer.from("still working"));
  await close(first);
  const second = open(dir);
  assert.equal(second.length, 1);
  await close(second);
});

test("a copy of a running queue can be opened", { skip: skip || process.platform === "win32" }, async (t) => {
  const dir = tempDir(t);
  const copy = path.join(tempDir(t), "copy");
  await otherProcess(t, dir);
  fs.cpSync(dir, copy, { recursive: true });
  assert.ok(fs.existsSync(path.join(copy, "lock")), "the lock was copied, too");
  const journal = open(copy);
  assert.equal(journal.length, 1);
  await close(journal);
});

test("a queue that cannot be opened is not kept locked", async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "000000000001.mqj");
  fs.writeFileSync(file, Buffer.from("NRMQJNL\x63future", "latin1"));
  assert.throws(() => open(dir), { code: "ERR_MSG_QUEUE_FORMAT" });
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  fs.unlinkSync(file);
  await close(open(dir));
});

test("closing a journal that could not be opened leaves other files alone", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "000000000001.mqj"), Buffer.from("NRMQJNL\x63future", "latin1"));
  const journal = new Journal(dir, { fs: fastFs, syncDelay: 0 });
  assert.throws(() => journal.open(), { code: "ERR_MSG_QUEUE_FORMAT" });
  // The system gives the number of a closed handle to the next file.
  const others = Array.from({ length: 8 }, () => fs.openSync(__filename, "r"));
  await close(journal);
  for (const fd of others) {
    fs.fstatSync(fd);
    fs.closeSync(fd);
  }
});

test("a file system that has no locks does not keep a queue closed", async (t) => {
  const dir = tempDir(t);
  const withoutLocks = {
    ...fastFs,
    openSync(file, flags, mode) {
      if (path.basename(file) === "lock") {
        throw Object.assign(new Error("ENOTSUP: operation not supported"), { code: "ENOTSUP" });
      }
      return fs.openSync(file, flags, mode);
    },
  };
  const journal = new Journal(dir, { fs: withoutLocks, syncDelay: 0 });
  journal.open();
  journal.enqueue(Buffer.from("stored"));
  await close(journal);
});

test("deleting a queue spares the files of a process that opened it in the meantime", { skip }, async (t) => {
  const dir = tempDir(t);
  const deleted = open(dir);
  await close(deleted);
  const other = await otherProcess(t, dir);
  deleted.destroy();
  await other.stop();
  const journal = open(dir);
  assert.equal(journal.length, 1);
  await close(journal);
});

test("a queue node says who uses its storage and starts by itself once it is free", { skip }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const userDir = tempDir(t);
  const directory = queueDirectory({ userDir }, "queue-1");
  const other = await otherProcess(t, directory);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  const control = runtime.control();
  runtime.flowsStarted();
  assert.deepEqual(lastStatus(queue), { fill: "red", shape: "ring", text: "msg-queue.status.unavailable" });
  const pid = process.platform === "win32" ? "?" : other.pid;
  const inUse = `msg-queue.errors.in-use ${JSON.stringify({ directory, pid })}`;
  assert.deepEqual(queue.errors, [inUse]);
  assert.equal((await runtime.receive(queue, { payload: "too early" })).error.message, inUse);
  assert.equal((await runtime.receive(control, { payload: 1 })).error.message, inUse);

  t.mock.timers.tick(60000);
  assert.deepEqual(queue.errors, [inUse], "waiting is reported once");
  assert.equal(queue.getQueueState(), null);

  await other.stop();
  t.mock.timers.tick(60000);
  assert.equal(queue.getQueueState().queued, 1);
  assert.equal(lastStatus(queue).queued, 1);
  assert.equal((await runtime.receive(queue, { payload: "stored" })).error, null);
  await runtime.stop(queue);
  assert.deepEqual(queue.errors, [inUse]);
});

test("a queue node that is stopped while it waits for its storage does not open it later", { skip }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const userDir = tempDir(t);
  const other = await otherProcess(t, queueDirectory({ userDir }, "queue-1"));
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  await runtime.stop(queue);
  await other.stop();
  t.mock.timers.tick(60000);
  assert.equal(queue.getQueueState(), null);
  assert.equal(fs.existsSync(path.join(queue.directory, "lock")), false);
});

test("waiting also works for a directory with a name of an early version", { skip: skip || process.platform === "win32" }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const userDir = tempDir(t);
  const legacy = path.join(userDir, "msg-queue", "1234");
  const blocker = open(legacy);
  blocker.enqueue(Buffer.from("old"));
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue("1234");
  t.mock.timers.tick(60000);
  await close(blocker);
  t.mock.timers.tick(60000);
  assert.equal(queue.errors.length, 1);
  assert.match(queue.errors[0], /^msg-queue\.errors\.in-use /);
  assert.equal(queue.directory, legacy);
  assert.equal(queue.getQueueState().queued, 1);
  await runtime.stop(queue);
});

test("a release that waited for the storage continues once it is free", { skip }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const userDir = tempDir(t);
  const before = createRuntime({ userDir });
  const first = before.queue();
  for (const payload of [1, 2, 3]) {
    assert.equal((await before.receive(first, { payload })).error, null);
  }
  // As left by a process that was killed before it could release anything.
  first.setReleaseCount(2);
  const crashed = path.join(tempDir(t), "after-crash");
  copyRunning(userDir, crashed);
  await before.stop(first);

  const directory = queueDirectory({ userDir: crashed }, "queue-1");
  const blocker = new Journal(directory, { fs: fastFs, syncDelay: 0 });
  blocker.open();
  const runtime = createRuntime({ userDir: crashed });
  const queue = runtime.queue();
  runtime.flowsStarted();
  await close(blocker);
  t.mock.timers.tick(60000);
  await quiet(queue);
  assert.deepEqual(payloads(queue.sent), [1, 2]);
  await runtime.stop(queue);
});
