"use strict";

// A deploy stops a queue and starts it again in the same process. The new
// journal takes over what the old one knew about its files, instead of
// reading all of them again. It must never do so when a file has changed.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { Journal, FILE_HEADER_BYTES } = require("../lib/journal");
const { createRuntime, fastFs, payloads, quiet, segmentFiles, smallDisk, tempDir, tick } = require("./support");

/** Counts the bytes that are read from the files of a queue. */
function meteredDisk(base = fastFs) {
  const names = new Map();
  const disk = {
    ...base,
    bytes: 0,
    flushing: 0,
    fsync(fd, callback) {
      disk.flushing += 1;
      base.fsync(fd, (err) => {
        disk.flushing -= 1;
        callback(err);
      });
    },
    openSync(file, ...rest) {
      const fd = base.openSync(file, ...rest);
      names.set(fd, String(file));
      return fd;
    },
    readSync(fd, ...rest) {
      const count = base.readSync(fd, ...rest);
      if (names.get(fd).endsWith(".mqj")) {
        disk.bytes += count;
      }
      return count;
    },
  };
  return disk;
}

const SEGMENT = 2000;
const LONG_AGO = 1000000000;
const body = (index) => Buffer.from(`message-${index} `.padEnd(100, "."));
const text = (item) => item.payload.toString().split(" ")[0];
const names = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => `message-${from + index}`);

function open(dir, options = {}) {
  const complaints = [];
  const complain = (info) => complaints.push(info);
  const journal = new Journal(dir, { fs: fastFs, syncDelay: 0, segmentBytes: SEGMENT, onWarn: complain, onError: complain, ...options });
  const report = journal.open();
  return { journal, report, complaints };
}

function close(journal) {
  return new Promise((resolve) => {
    journal.close(resolve);
  });
}

function readAll(journal) {
  const out = [];
  for (let item = journal.read(); item !== null; item = journal.read()) {
    out.push(text(item));
  }
  return out;
}

/** A closed queue with the messages 31 to 100 in several files, and 7 to release. */
async function closed(dir, options) {
  const { journal } = open(dir, options);
  for (let i = 1; i <= 100; i += 1) {
    journal.enqueue(body(i));
  }
  for (let i = 1; i <= 30; i += 1) {
    journal.read();
  }
  journal.setRemaining(7);
  journal.checkpoint();
  await close(journal);
  assert.ok(segmentFiles(dir).length > 3);
  return journal.handover;
}

test("a handover replaces reading the files", async (t) => {
  const dir = tempDir(t);
  const handover = await closed(dir);
  assert.notEqual(handover, null);

  const whole = meteredDisk();
  const read = open(path.join(dir), { fs: whole });
  const stored = read.journal.bytes;
  assert.ok(whole.bytes >= stored, "without a handover everything is read");
  await close(read.journal);

  const disk = meteredDisk();
  const { journal, report, complaints } = open(dir, { fs: disk, handover: read.journal.handover });
  assert.equal(disk.bytes, 0, "nothing is read");
  assert.deepEqual(report, { messages: 70, remaining: 7, tornBytes: 0, damagedBytes: 0 });
  assert.equal(journal.bytes, segmentFiles(dir).reduce((sum, file) => sum + fs.statSync(file).size, 0));
  assert.equal(journal.enqueue(body(101)), 101, "numbers continue");
  assert.deepEqual(readAll(journal), names(31, 101));
  assert.deepEqual(complaints, [], "reading starts at the first stored message, not inside another one");
  journal.checkpoint();
  await new Promise((resolve, reject) => {
    journal.sync((err) => (err ? reject(err) : resolve()));
  });
  await close(journal);
  assert.equal(segmentFiles(dir).length, 1, "used-up files are deleted");
});

test("a queue can be handed over any number of times", async (t) => {
  const dir = tempDir(t);
  let handover = await closed(dir);
  let next = 101;
  const seen = [];
  for (let round = 0; round < 12; round += 1) {
    const disk = meteredDisk();
    const { journal, report, complaints } = open(dir, { fs: disk, handover });
    assert.equal(disk.bytes, 0);
    assert.equal(report.remaining, 7 + round);
    journal.enqueue(body(next));
    next += 1;
    for (let i = 0; i < 9 && journal.length > 0; i += 1) {
      seen.push(text(journal.read()));
    }
    assert.deepEqual(complaints, []);
    journal.setRemaining(journal.remaining + 1);
    journal.checkpoint();
    await close(journal);
    handover = journal.handover;
  }
  assert.deepEqual(seen, names(31, 112));
  // The files alone say the same as the last handover.
  const { journal, report } = open(dir);
  assert.deepEqual(report, { messages: 0, remaining: 19, tornBytes: 0, damagedBytes: 0 });
  assert.equal(journal.enqueue(body(113)), 113);
  await close(journal);
});

test("a changed, missing or additional file makes the handover worthless", async (t) => {
  const flip = (file) => {
    // One bit in the content of a message; size and time stay the same.
    const fd = fs.openSync(file, "r+");
    const at = FILE_HEADER_BYTES + fs.readFileSync(file).subarray(FILE_HEADER_BYTES).indexOf("message-") + 2;
    const byte = Buffer.alloc(1);
    fs.readSync(fd, byte, 0, 1, at);
    fs.writeSync(fd, Buffer.from([byte[0] ^ 1]), 0, 1, at);
    fs.closeSync(fd);
    fs.utimesSync(file, LONG_AGO, LONG_AGO);
  };
  const changes = {
    "changed first": (files) => flip(files[0]),
    "changed in the middle": (files) => flip(files[2]),
    "changed last": (files) => flip(files.at(-1)),
    shortened: (files) => fs.truncateSync(files.at(-1), fs.statSync(files.at(-1)).size - 1),
    replaced: (files) => {
      fs.copyFileSync(files[1], `${files[1]}.new`);
      fs.renameSync(`${files[1]}.new`, files[1]);
    },
    missing: (files) => fs.unlinkSync(files[1]),
    additional: (files) => fs.copyFileSync(files.at(-1), path.join(path.dirname(files[0]), "000000000099.mqj")),
  };
  for (const [name, change] of Object.entries(changes)) {
    const dir = tempDir(t);
    await closed(dir);
    for (const file of segmentFiles(dir)) {
      // A time that can be set again exactly.
      fs.utimesSync(file, LONG_AGO, LONG_AGO);
    }
    const { journal: previous } = open(dir);
    await close(previous);
    const { handover } = previous;
    change(segmentFiles(dir));
    const copy = path.join(tempDir(t), "copy");
    fs.cpSync(dir, copy, { recursive: true });
    const disk = meteredDisk();
    const { journal, report } = open(dir, { fs: disk, handover });
    assert.ok(disk.bytes > 0, `${name}: the files are read`);
    const reference = open(copy);
    assert.deepEqual(report, reference.report, name);
    assert.deepEqual(readAll(journal), readAll(reference.journal), name);
    await close(journal);
    await close(reference.journal);
  }
});

test("a handover of another directory is not used", async (t) => {
  const [one, two] = [tempDir(t), tempDir(t)];
  // Both have files of the same names, with different content.
  await closed(one);
  await closed(two);
  const first = open(one).journal;
  await close(first);
  const { handover } = first;
  const second = open(two).journal;
  second.read();
  second.setRemaining(3);
  await close(second);
  assert.deepEqual(segmentFiles(two).map((file) => path.basename(file)), segmentFiles(one).map((file) => path.basename(file)));
  const { journal, report } = open(two, { handover });
  assert.deepEqual(report, { messages: 69, remaining: 3, tornBytes: 0, damagedBytes: 0 });
  await close(journal);
});

test("there is no handover after a failed close or from the reserve", async (t) => {
  const failing = { ...fastFs };
  const first = open(tempDir(t), { fs: failing }).journal;
  first.enqueue(body(1));
  failing.fsyncSync = () => {
    throw Object.assign(new Error("simulated"), { code: "EIO" });
  };
  await close(first);
  assert.equal(first.handover, null, "nobody knows what reached the disk");

  // Files of the reserve are written in place, their size says nothing.
  const root = tempDir(t);
  const disk = smallDisk(root);
  const dir = path.join(root, "queue");
  const second = open(dir, { fs: disk.fs, segmentBytes: 1024 * 1024 }).journal;
  for (let i = 1; i <= 50; i += 1) {
    second.enqueue(body(i));
  }
  disk.leave(0);
  for (let i = 1; i <= 40; i += 1) {
    second.read();
    second.checkpoint();
  }
  assert.ok(fs.readdirSync(dir).filter((name) => name.startsWith("reserve-")).length < 2, "the reserve is in use");
  await close(second);
  assert.equal(second.handover, null);
  const { journal, report } = open(dir, { fs: disk.fs });
  assert.equal(report.messages, 10);
  await close(journal);
});

test("a deploy does not read the stored messages again, a restart does", async (t) => {
  const userDir = tempDir(t);
  const disk = meteredDisk();
  const overrides = { journalOptions: { fs: disk, syncDelay: 0, segmentBytes: SEGMENT } };
  const runtime = createRuntime({ userDir, overrides });
  let queue = runtime.queue();
  for (let i = 1; i <= 60; i += 1) {
    await runtime.receive(queue, { payload: i });
  }
  // Windows sets the time of a file when it is closed, and a flush that is
  // still running keeps it open. The files would then be read, which is slower
  // but correct.
  const flushed = async () => {
    while (disk.flushing > 0) {
      await tick();
    }
  };
  for (let round = 1; round <= 3; round += 1) {
    await flushed();
    await runtime.stop(queue);
    disk.bytes = 0;
    queue = runtime.queue();
    assert.equal(disk.bytes, 0, `deploy ${round}`);
    await runtime.receive(runtime.control(), { payload: 10 });
    await quiet(queue);
    assert.deepEqual(payloads(queue.sent), names(round * 10 - 9, round * 10).map((name) => Number(name.slice(8))));
  }
  // Disabled for a while, then enabled again.
  await flushed();
  await runtime.stop(queue, { removed: true });
  disk.bytes = 0;
  queue = runtime.queue();
  assert.equal(disk.bytes, 0);
  assert.equal(queue.getQueueState().queued, 30);
  await runtime.stop(queue);

  const restarted = createRuntime({ userDir, overrides });
  disk.bytes = 0;
  queue = restarted.queue();
  assert.ok(disk.bytes > 0);
  assert.equal(queue.getQueueState().queued, 30);
  await restarted.stop(queue);
});

test("damage is reported once, not again with every deploy", async (t) => {
  const userDir = tempDir(t);
  const first = createRuntime({ userDir });
  const queue = first.queue();
  await first.receive(queue, { payload: "damaged" });
  await first.receive(queue, { payload: "intact" });
  await first.stop(queue);
  const [file] = segmentFiles(queue.directory);
  const content = fs.readFileSync(file);
  content[content.indexOf("damaged")] ^= 1;
  fs.writeFileSync(file, content);

  const runtime = createRuntime({ userDir });
  const started = runtime.queue();
  assert.equal(started.errors.length, 1);
  await runtime.stop(started);
  const deployed = runtime.queue();
  assert.deepEqual(deployed.errors, []);
  await runtime.receive(runtime.control(), { payload: 5 });
  await quiet(deployed);
  assert.deepEqual(payloads(deployed.sent), ["intact"]);
  await runtime.stop(deployed);
});
