"use strict";

// What still works when the disk is full: everything that empties the queue.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { Journal } = require("../lib/journal");
const { createRuntime, lastStatus, payloads, quiet, segmentFiles, smallDisk, tempDir } = require("./support");

const FULL = { code: "ENOSPC" };

function open(dir, disk, options = {}) {
  const journal = new Journal(dir, { fs: disk.fs, syncDelay: 200, ...options });
  const report = journal.open();
  return { journal, report };
}

function close(journal) {
  return new Promise((resolve) => {
    journal.close(resolve);
  });
}

function fill(journal, count, size = 60) {
  for (let i = 1; i <= count; i += 1) {
    journal.enqueue(Buffer.from(String(i).padEnd(size)));
  }
}

/** Releases one message as the node does, and returns its number. */
function release(journal) {
  let record;
  journal.changeState(() => {
    record = journal.read();
    journal.setRemaining(Math.max(0, journal.remaining - 1));
  });
  return Number(record.payload.toString());
}

const reserves = (dir) => ["reserve-1", "reserve-2"].map((name) => path.join(dir, name)).filter((file) => fs.existsSync(file));

for (const greedy of [false, true]) {
  const others = greedy ? ", and another program takes all space that becomes free" : "";

  test(`every message can be released on a full disk${others}`, async (t) => {
    const dir = tempDir(t);
    const disk = smallDisk(dir);
    const { journal } = open(dir, disk);
    // Recording the release of small messages takes more space than the reserve has.
    const count = 5000;
    fill(journal, count);
    disk.leave(0);
    disk.greedy = greedy;
    assert.throws(() => journal.enqueue(Buffer.alloc(8192)), FULL);
    journal.changeState(() => journal.setRemaining(count));
    let most = 0;
    for (let i = 1; i <= count; i += 1) {
      assert.equal(release(journal), i);
      if (i % 50 === 0) {
        most = Math.max(most, segmentFiles(dir).length);
      }
    }
    assert.equal(journal.length, 0);
    assert.equal(journal.remaining, 0);
    assert.ok(most <= 2, `the files of the reserve replace each other, found ${most}`);
    await close(journal);

    disk.greedy = false;
    disk.leave(1024 * 1024);
    const reopened = open(dir, disk);
    assert.deepEqual(reopened.report, { messages: 0, remaining: 0, tornBytes: 0, damagedBytes: 0 });
    assert.equal(reopened.journal.enqueue(Buffer.from("next")), count + 1);
    await close(reopened.journal);
  });

  test(`a queue can be emptied on a full disk${others}`, async (t) => {
    const dir = tempDir(t);
    const disk = smallDisk(dir);
    const errors = [];
    const { journal } = open(dir, disk, { onError: (err) => errors.push(err) });
    for (const step of [1, 2, 3]) {
      disk.greedy = false;
      disk.leave(1024 * 1024);
      fill(journal, 300, 1000);
      disk.leave(0);
      disk.greedy = greedy;
      assert.throws(() => journal.enqueue(Buffer.alloc(8192)), FULL);
      assert.equal(journal.clear(), true);
      assert.equal(journal.length, 0);
      assert.equal(segmentFiles(dir).length, 1);
      assert.equal(journal.clear(), true, `again without a message, step ${step}`);
    }
    assert.deepEqual(errors, [], "a reset that works reports no error");
    if (!greedy) {
      assert.equal(journal.enqueue(Buffer.from("the emptied queue made room")), 901);
    }
    await close(journal);
  });

  test(`restarts and crashes during a release on a full disk repeat and lose nothing${others}`, async (t) => {
    const root = tempDir(t);
    const dir = path.join(root, "queue");
    const disk = smallDisk(root);
    let { journal } = open(dir, disk);
    const count = 2000;
    fill(journal, count);
    disk.leave(0);
    disk.greedy = greedy;
    for (let i = 1; i <= count; i += 1) {
      assert.equal(release(journal), i);
      if (i % 97 === 0 || i > count - 3) {
        // The files as a killed process leaves them, on a disk that is just as full.
        const crashed = tempDir(t);
        for (const file of [...segmentFiles(dir), ...reserves(dir)]) {
          fs.copyFileSync(file, path.join(crashed, path.basename(file)));
        }
        const full = smallDisk(crashed);
        full.leave(0);
        full.greedy = greedy;
        const { journal: after, report } = open(crashed, full);
        assert.deepEqual(report, { messages: count - i, remaining: 0, tornBytes: 0, damagedBytes: 0 });
        if (i < count) {
          assert.equal(release(after), i + 1);
        }
        await close(after);
      }
      if (i % 211 === 0) {
        await close(journal);
        const reopened = open(dir, disk);
        assert.deepEqual(reopened.report, { messages: count - i, remaining: 0, tornBytes: 0, damagedBytes: 0 });
        journal = reopened.journal;
      }
    }
    await close(journal);
  });
}

test("new messages wait until the reserve is complete again", async (t) => {
  const dir = tempDir(t);
  const disk = smallDisk(dir);
  const warnings = [];
  const { journal } = open(dir, disk, { onWarn: (info) => warnings.push(info.code) });
  assert.equal(reserves(dir).length, 2);
  const size = reserves(dir).reduce((sum, file) => sum + fs.statSync(file).size, 0);
  assert.equal(size, 65536, "as documented");
  fill(journal, 200, 1000);
  disk.leave(0);
  for (let i = 1; warnings.length === 0; i += 1) {
    journal.changeState(() => journal.setRemaining(i));
  }
  assert.deepEqual(warnings, ["reserve"]);
  assert.equal(reserves(dir).length, 1, "one part is in use");
  // These would even fit into the file that is in use, at the expense of the next releases.
  for (const bytes of [0, 4096, 28672]) {
    disk.leave(bytes);
    assert.throws(() => journal.enqueue(Buffer.from("small")), FULL);
    assert.equal(reserves(dir).length, 1, "nothing incomplete remains");
  }
  assert.equal(journal.length, 200);

  // Other files were deleted: the reserve comes first, then the message.
  disk.leave(65536);
  assert.equal(journal.enqueue(Buffer.from("small")), 201);
  assert.equal(reserves(dir).length, 2);
  assert.deepEqual(warnings, ["reserve"]);
  disk.leave(1024 * 1024);
  const files = segmentFiles(dir).length;
  fill(journal, 100, 1000);
  assert.equal(segmentFiles(dir).length, files, "the file in use has become an ordinary one");
  await close(journal);

  const reopened = open(dir, disk);
  assert.deepEqual([reopened.report.messages, reopened.report.tornBytes, reopened.report.damagedBytes], [301, 0, 0]);
  for (let i = 1; i <= 200; i += 1) {
    assert.equal(release(reopened.journal), i);
  }
  assert.equal(reopened.journal.read().payload.toString(), "small");
  await close(reopened.journal);
});

test("used-up files of the reserve that could not be put back are no damage", async (t) => {
  const dir = tempDir(t);
  const disk = smallDisk(dir);
  const { journal } = open(dir, disk);
  fill(journal, 900);
  disk.leave(0);
  // As after a crash between the next file and the removal of the last one.
  const keep = (method) => (file, ...rest) => {
    if (file.endsWith(".mqj") && fs.statSync(file).size === 32768) {
      throw Object.assign(new Error("simulated"), { code: "EPERM" });
    }
    return fs[method](file, ...rest);
  };
  Object.assign(disk.fs, { renameSync: keep("renameSync"), unlinkSync: keep("unlinkSync") });
  let released = 0;
  while (segmentFiles(dir).length < 3) {
    released += 1;
    assert.equal(release(journal), released);
  }
  await close(journal);
  const { journal: after, report } = open(dir, smallDisk(dir));
  assert.deepEqual(report, { messages: 900 - released, remaining: 0, tornBytes: 0, damagedBytes: 0 });
  assert.equal(segmentFiles(dir).length, 2, "and they are removed");
  assert.equal(release(after), released + 1);
  await close(after);
});

for (const stage of ["write", "rename", "directory"]) {
  test(`a failure while the reserve is put to use (${stage}) releases nothing`, { skip: stage === "directory" && process.platform === "win32" }, async (t) => {
    const dir = tempDir(t);
    const disk = smallDisk(dir);
    const paths = new Map();
    let failing = false;
    const fail = (when) => {
      if (failing && when) {
        throw Object.assign(new Error("simulated"), { code: "EIO" });
      }
    };
    const { writevSync } = disk.fs;
    let renamed = false;
    Object.assign(disk.fs, {
      openSync(file, ...rest) {
        const fd = fs.openSync(file, ...rest);
        paths.set(fd, file);
        return fd;
      },
      writevSync(fd, ...rest) {
        fail(stage === "write" && path.basename(paths.get(fd)).startsWith("reserve"));
        return writevSync(fd, ...rest);
      },
      renameSync(from, to) {
        fail(stage === "rename");
        fs.renameSync(from, to);
        renamed = true;
      },
      fsyncSync(fd) {
        fail(stage === "directory" && renamed && paths.get(fd) === dir);
      },
    });
    const { journal } = open(dir, disk);
    fill(journal, 100);
    journal.changeState(() => journal.setRemaining(100));
    disk.leave(0);
    disk.greedy = true;
    failing = true;
    let released = 0;
    assert.throws(() => {
      for (;;) {
        assert.equal(release(journal), released + 1);
        released += 1;
      }
    }, { code: "EIO" });
    assert.equal(journal.length, 100 - released);
    assert.equal(journal.remaining, 100 - released);
    failing = false;
    await close(journal);
    disk.greedy = false;
    disk.leave(1024 * 1024);
    const { journal: after, report } = open(dir, disk);
    assert.equal(report.messages, 100 - released);
    assert.equal(report.remaining, 100 - released);
    assert.equal(report.damagedBytes, 0);
    assert.equal(release(after), released + 1);
    await close(after);
  });
}

test("the reserve is written once and removed with the queue", async (t) => {
  const dir = path.join(tempDir(t), "queue");
  const disk = smallDisk(path.dirname(dir));
  const first = open(dir, disk).journal;
  const before = reserves(dir).map((file) => fs.readFileSync(file));
  assert.equal(before.length, 2);
  await close(first);
  const second = open(dir, disk).journal;
  assert.deepEqual(reserves(dir).map((file) => fs.readFileSync(file)), before, "a start does not write it again");
  await close(second);
  fs.truncateSync(reserves(dir)[0], 100);
  const third = open(dir, disk).journal;
  assert.deepEqual(reserves(dir).map((file) => fs.statSync(file).size), before.map((data) => data.length), "an incomplete one is replaced");
  await close(third);
  third.destroy();
  assert.equal(fs.existsSync(dir), false);
});

test("a reserve that cannot be created for another reason does not stop the queue", async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, "reserve-1"));
  const { journal } = open(dir, smallDisk(dir));
  assert.equal(journal.enqueue(Buffer.from("stored")), 1);
  assert.equal(journal.read().payload.toString(), "stored");
  await close(journal);
});

test("on a full disk a queue node rejects messages but obeys its control nodes", async (t) => {
  const userDir = tempDir(t);
  const disk = smallDisk(userDir);
  const runtime = createRuntime({ userDir, overrides: { journalOptions: { fs: disk.fs, syncDelay: 0 } } });
  const queue = runtime.queue();
  const control = runtime.control();
  const text = "x".repeat(500);
  for (let i = 1; i <= 100; i += 1) {
    assert.equal((await runtime.receive(queue, { payload: i, text })).error, null);
  }
  disk.leave(0);
  const large = { payload: "large", text: "x".repeat(9000) };
  assert.match((await runtime.receive(queue, large)).error.message, /^msg-queue\.errors\.not-stored .*ENOSPC/);
  assert.equal(lastStatus(queue).text.split(" ")[0], "msg-queue.status.storage-error");

  assert.equal((await runtime.receive(control, { payload: 60 })).error, null);
  await quiet(queue);
  assert.deepEqual(payloads(queue.sent), Array.from({ length: 60 }, (_, i) => i + 1));
  assert.equal(queue.warnings.length, 1);
  assert.match(queue.warnings[0], /^msg-queue\.warn\.reserve /);
  assert.equal((await runtime.receive(control, { reset: true })).error, null);
  assert.equal(queue.getQueueState().queued, 0);
  assert.equal((await runtime.receive(queue, { payload: "after" })).error, null);
  assert.equal(queue.warnings.length, 1);
  await runtime.stop(queue);
});
