"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const { Journal, FILE_HEADER_BYTES, RECORD_HEADER_BYTES, FORMAT_VERSION } = require("../lib/journal");
const { crc32js } = require("../lib/crc32");
const { tempDir, segmentFiles, fastFs } = require("./support");

const referenceCrc = typeof zlib.crc32 === "function" ? zlib.crc32 : crc32js;

const TYPE_MESSAGE = 1;
const TYPE_STATE = 2;
const FILE_HEADER = Buffer.concat([Buffer.from("NRMQJNL", "latin1"), Buffer.from([FORMAT_VERSION])]);

// An encoder written from the format description, independent of the one in
// lib/journal.js.
function record(type, seq, payload, codec = 0) {
  const header = Buffer.alloc(RECORD_HEADER_BYTES);
  Buffer.from([0xab, 0x4d, 0x51, 0x0a]).copy(header, 0);
  header[4] = type;
  header[5] = codec;
  header.writeBigUInt64LE(BigInt(seq), 8);
  header.writeUInt32LE(payload.length, 16);
  header.writeUInt32LE(referenceCrc(Buffer.concat([header.subarray(4, 20), payload])), 20);
  return Buffer.concat([header, payload]);
}

function stateRecord(head, next, remaining) {
  return record(TYPE_STATE, next, Buffer.from(JSON.stringify({ head, next, remaining })));
}

function body(index) {
  return Buffer.from(`message-${index}`);
}

// Tests flush at once unless they are about the wait before a flush.
function open(dir, options) {
  const journal = new Journal(dir, { syncDelay: 0, ...options });
  const report = journal.open();
  return { journal, report };
}

function close(journal) {
  return new Promise((resolve) => {
    journal.close(resolve);
  });
}

function synced(journal) {
  return new Promise((resolve, reject) => {
    journal.sync((err) => (err ? reject(err) : resolve()));
  });
}

function readAll(journal) {
  const out = [];
  for (let item = journal.read(); item !== null; item = journal.read()) {
    out.push(item.payload.toString());
  }
  return out;
}

function expected(from, to) {
  const out = [];
  for (let i = from; i <= to; i += 1) {
    out.push(`message-${i}`);
  }
  return out;
}

// A file system whose asynchronous fsync only completes when the test says so.
function deferredFsync() {
  const pending = [];
  return {
    pending,
    fs: {
      ...fs,
      fsync(fd, callback) {
        pending.push(() => callback(null));
      },
    },
    completeOne() {
      pending.shift()();
    },
    completeAll() {
      while (pending.length > 0) {
        pending.shift()();
      }
    },
  };
}

// Deterministic pseudo random numbers, so that a failure can be reproduced.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("a new queue is empty", async (t) => {
  const dir = path.join(tempDir(t), "nested", "queue");
  const { journal, report } = open(dir);
  assert.deepEqual(report, { messages: 0, remaining: 0, tornBytes: 0, damagedBytes: 0 });
  assert.equal(journal.length, 0);
  assert.equal(journal.remaining, 0);
  assert.equal(journal.read(), null);
  assert.equal(segmentFiles(dir).length, 1);
  await close(journal);
});

test("messages come back in the order in which they were stored", async (t) => {
  const { journal } = open(tempDir(t));
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(journal.enqueue(body(i), 7), i);
  }
  assert.equal(journal.length, 5);
  const first = journal.read();
  assert.equal(first.seq, 1);
  assert.equal(first.codec, 7);
  assert.equal(first.payload.toString(), "message-1");
  assert.equal(journal.length, 4);
  assert.deepEqual(readAll(journal), expected(2, 5));
  assert.equal(journal.length, 0);
  assert.equal(journal.read(), null);
  await close(journal);
});

test("an empty payload is a valid message", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  first.enqueue(Buffer.alloc(0), 1);
  first.enqueue(body(2), 1);
  await close(first);
  const { journal } = open(dir);
  assert.equal(journal.read().payload.length, 0);
  assert.equal(journal.read().payload.toString(), "message-2");
  await close(journal);
});

test("messages and the release counter survive closing and reopening", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  for (let i = 1; i <= 4; i += 1) {
    first.enqueue(body(i));
  }
  first.setRemaining(9);
  first.checkpoint();
  await close(first);

  const { journal, report } = open(dir);
  assert.equal(report.messages, 4);
  assert.equal(report.remaining, 9);
  assert.equal(report.tornBytes, 0);
  assert.equal(report.damagedBytes, 0);
  assert.equal(journal.length, 4);
  assert.equal(journal.remaining, 9);
  assert.deepEqual(readAll(journal), expected(1, 4));
  await close(journal);
});

test("closing writes a release counter that was not checkpointed yet", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  first.setRemaining(3);
  await close(first);
  const { journal } = open(dir);
  assert.equal(journal.remaining, 3);
  await close(journal);
});

test("delivered messages are not delivered again after a restart", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  for (let i = 1; i <= 5; i += 1) {
    first.enqueue(body(i));
  }
  assert.equal(first.read().payload.toString(), "message-1");
  assert.equal(first.read().payload.toString(), "message-2");
  first.checkpoint();
  await close(first);

  const second = open(dir).journal;
  assert.equal(second.length, 3);
  assert.equal(second.read().payload.toString(), "message-3");
  second.checkpoint();
  // New messages continue the numbering instead of reusing delivered numbers.
  assert.equal(second.enqueue(body(6)), 6);
  await close(second);

  const { journal } = open(dir);
  assert.deepEqual(readAll(journal), ["message-4", "message-5", "message-6"]);
  await close(journal);
});

test("a killed process keeps everything that was written", async (t) => {
  const dir = tempDir(t);
  const crashed = path.join(tempDir(t), "copy");
  const first = open(dir).journal;
  for (let i = 1; i <= 6; i += 1) {
    first.enqueue(body(i));
  }
  first.read();
  first.read();
  first.setRemaining(4);
  first.checkpoint();
  // Taken out of the queue, but the process dies before the next checkpoint:
  // the message was never sent and has to come back.
  first.read();
  // The files as a killed process leaves them: nothing is flushed or closed.
  fs.cpSync(dir, crashed, { recursive: true });
  await close(first);

  const { journal, report } = open(crashed);
  assert.equal(report.messages, 4);
  assert.equal(report.remaining, 4);
  assert.equal(report.tornBytes, 0);
  assert.deepEqual(readAll(journal), expected(3, 6));
  await close(journal);
});

test("a large queue spreads over several files and used-up files are deleted", async (t) => {
  const dir = tempDir(t);
  const options = { segmentBytes: 1024 };
  const first = open(dir, options).journal;
  for (let i = 1; i <= 200; i += 1) {
    first.enqueue(body(i));
  }
  const filesWhenFull = segmentFiles(dir).length;
  assert.ok(filesWhenFull > 5, `expected several files, got ${filesWhenFull}`);
  for (const file of segmentFiles(dir).slice(0, -1)) {
    assert.ok(fs.statSync(file).size <= 1024, "no file exceeds the configured size");
  }
  await close(first);

  const second = open(dir, options).journal;
  assert.equal(second.length, 200);
  for (let i = 1; i <= 120; i += 1) {
    assert.equal(second.read().payload.toString(), `message-${i}`);
  }
  second.checkpoint();
  await synced(second);
  const filesHalfway = segmentFiles(dir).length;
  assert.ok(filesHalfway < filesWhenFull, "files of delivered messages are deleted");
  assert.equal(second.length, 80);
  await close(second);

  const third = open(dir, options).journal;
  assert.deepEqual(readAll(third), expected(121, 200));
  third.checkpoint();
  await synced(third);
  assert.equal(segmentFiles(dir).length, 1, "an empty queue keeps a single file");
  assert.equal(third.enqueue(body(201)), 201);
  await close(third);

  const { journal } = open(dir, options);
  assert.deepEqual(readAll(journal), ["message-201"]);
  await close(journal);
});

test("used-up files are only deleted once the delivery is on disk", async (t) => {
  const dir = tempDir(t);
  const disk = deferredFsync();
  const { journal } = open(dir, { segmentBytes: 512, fs: disk.fs });
  for (let i = 1; i <= 40; i += 1) {
    journal.enqueue(body(i));
  }
  // A flush that started with the first message is still running.
  assert.equal(disk.pending.length, 1);
  const before = segmentFiles(dir).length;
  assert.ok(before > 2);
  readAll(journal);
  journal.checkpoint();
  // The state record that marks everything as delivered is written but not
  // flushed. After a power failure the older files would still be needed.
  assert.equal(segmentFiles(dir).length, before);
  // The running flush ends. It started before the messages were delivered,
  // so it says nothing about the delivery.
  disk.completeOne();
  assert.equal(segmentFiles(dir).length, before, "a flush from before the delivery does not allow deleting");
  assert.equal(disk.pending.length, 1, "a flush for the delivery follows");
  disk.completeOne();
  assert.equal(segmentFiles(dir).length, 1);
  await close(journal);
});

test("an emptied queue shrinks back to one small file", async (t) => {
  const dir = tempDir(t);
  assert.equal(new Journal(dir).compactBytes, 1024 * 1024, "by default an idle queue keeps at most one megabyte");
  const { journal } = open(dir, { segmentBytes: 1 << 20, compactBytes: 2048 });
  for (let i = 1; i <= 100; i += 1) {
    journal.enqueue(Buffer.alloc(100, i));
  }
  assert.ok(journal.bytes > 10000);
  while (journal.read() !== null) {
    // drain
  }
  journal.checkpoint();
  const files = segmentFiles(dir);
  assert.equal(files.length, 1);
  assert.ok(fs.statSync(files[0]).size < 200, "only the current state is left");
  assert.equal(journal.enqueue(body(101)), 101);
  assert.deepEqual(readAll(journal), ["message-101"]);
  await close(journal);
});

test("the release counter alone does not let the journal grow without bound", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir, { compactBytes: 4096, fs: fastFs });
  // Messages that are passed straight through only change the counter.
  for (let i = 100000; i > 99000; i -= 1) {
    journal.setRemaining(i);
    journal.checkpoint();
  }
  assert.equal(segmentFiles(dir).length, 1);
  assert.ok(journal.bytes < 8192);
  await close(journal);
  const reopened = open(dir).journal;
  assert.equal(reopened.remaining, 99001);
  await close(reopened);
});

test("a message larger than a file is stored whole", async (t) => {
  const dir = tempDir(t);
  const big = Buffer.alloc(50000);
  for (let i = 0; i < big.length; i += 1) {
    big[i] = (i * 31) & 0xff;
  }
  const first = open(dir, { segmentBytes: 4096 }).journal;
  first.enqueue(body(1));
  first.enqueue(big);
  first.enqueue(body(3));
  await close(first);

  const { journal } = open(dir, { segmentBytes: 4096 });
  assert.equal(journal.read().payload.toString(), "message-1");
  assert.ok(journal.read().payload.equals(big));
  assert.equal(journal.read().payload.toString(), "message-3");
  await close(journal);
});

test("a returned message stays intact while later messages are read", async (t) => {
  const dir = tempDir(t);
  const first = open(dir, { fs: fastFs }).journal;
  const content = (index) => Buffer.alloc(1024, index % 251);
  // More than the queue reads from the file in one go.
  for (let i = 1; i <= 2500; i += 1) {
    first.enqueue(content(i));
  }
  await close(first);

  const { journal } = open(dir, { fs: fastFs });
  const kept = [journal.read(), journal.read()];
  kept[1].payload.fill(0);
  assert.ok(kept[0].payload.equals(content(1)), "changing one message does not change another");
  for (let i = 3; i <= 2500; i += 1) {
    assert.ok(journal.read().payload.equals(content(i)), `message ${i}`);
  }
  assert.ok(kept[0].payload.equals(content(1)), "reading on does not change a message that was returned earlier");
  await close(journal);
});

test("an incomplete last write is cut off, whatever its length", async (t) => {
  const dir = tempDir(t);
  const options = { fs: fastFs };
  const first = open(dir, options).journal;
  for (let i = 1; i <= 3; i += 1) {
    first.enqueue(body(i));
  }
  await close(first);
  const file = segmentFiles(dir)[0];
  const intact = fs.readFileSync(file);
  const torn = record(TYPE_MESSAGE, 4, body(4));

  for (let length = 1; length < torn.length; length += 1) {
    const copy = path.join(tempDir(t), "queue");
    fs.mkdirSync(copy);
    const target = path.join(copy, path.basename(file));
    fs.writeFileSync(target, Buffer.concat([intact, torn.subarray(0, length)]));

    const { journal, report } = open(copy, options);
    assert.equal(report.tornBytes, length, `cut after ${length} bytes`);
    assert.equal(report.damagedBytes, 0);
    assert.equal(report.messages, 3);
    // The file is usable again: a new message follows the intact ones.
    journal.enqueue(body(4));
    await close(journal);
    const reopened = open(copy, options);
    assert.equal(reopened.report.tornBytes, 0);
    assert.deepEqual(readAll(reopened.journal), expected(1, 4));
    await close(reopened.journal);
  }
});

test("zero bytes appended by the file system after a power failure are cut off", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  first.enqueue(body(1));
  await close(first);
  const file = segmentFiles(dir)[0];
  fs.appendFileSync(file, Buffer.alloc(5000));

  const { journal, report } = open(dir);
  assert.equal(report.tornBytes, 5000);
  assert.equal(fs.statSync(file).size, journal.bytes, "the file is cut back to its valid content");
  journal.enqueue(body(2));
  await close(journal);

  // The remains are gone for good and are not reported again.
  const reopened = open(dir);
  assert.equal(reopened.report.tornBytes, 0);
  assert.equal(reopened.report.damagedBytes, 0);
  assert.deepEqual(readAll(reopened.journal), ["message-1", "message-2"]);
  await close(reopened.journal);
});

test("damage inside a file loses only the damaged message", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  const offsets = [];
  for (let i = 1; i <= 5; i += 1) {
    offsets.push(first.bytes);
    first.enqueue(body(i));
  }
  first.setRemaining(2);
  first.checkpoint();
  await close(first);

  const file = segmentFiles(dir)[0];
  const content = fs.readFileSync(file);
  // Flip one bit in the payload of the second message.
  content[offsets[1] + RECORD_HEADER_BYTES + 2] ^= 0x01;
  fs.writeFileSync(file, content);

  const { journal, report } = open(dir);
  assert.equal(report.messages, 4);
  assert.equal(report.remaining, 2, "records behind the damage are still read");
  assert.equal(report.damagedBytes, RECORD_HEADER_BYTES + body(2).length);
  assert.equal(report.tornBytes, 0);
  assert.deepEqual(readAll(journal), ["message-1", "message-3", "message-4", "message-5"]);
  await close(journal);
});

test("damage in an older file loses only the damaged message", async (t) => {
  const dir = tempDir(t);
  const options = { segmentBytes: 512 };
  const first = open(dir, options).journal;
  for (let i = 1; i <= 60; i += 1) {
    first.enqueue(body(i));
  }
  await close(first);
  const files = segmentFiles(dir);
  assert.ok(files.length > 3);
  const content = fs.readFileSync(files[1]);
  // Destroy the header of the first message in the second file.
  const start = content.indexOf(Buffer.from("message-")) - RECORD_HEADER_BYTES;
  const lost = content.subarray(start + RECORD_HEADER_BYTES).toString("latin1").match(/^message-\d+/)[0];
  content.fill(0xff, start, start + 8);
  fs.writeFileSync(files[1], content);

  const { journal, report } = open(dir, options);
  assert.equal(report.messages, 59);
  assert.ok(report.damagedBytes > 0);
  const remaining = readAll(journal);
  assert.equal(remaining.length, 59);
  assert.ok(!remaining.includes(lost));
  assert.deepEqual(remaining, expected(1, 60).filter((name) => name !== lost));
  await close(journal);
});

test("damage that appears while the queue is running is skipped", async (t) => {
  const dir = tempDir(t);
  const warnings = [];
  const { journal } = open(dir, { onWarn: (info) => warnings.push(info) });
  const offsets = [];
  for (let i = 1; i <= 4; i += 1) {
    offsets.push(journal.bytes);
    journal.enqueue(body(i));
  }
  const file = segmentFiles(dir)[0];
  const fd = fs.openSync(file, "r+");
  fs.writeSync(fd, Buffer.from([0x00]), 0, 1, offsets[1] + 20);
  fs.closeSync(fd);

  assert.deepEqual(readAll(journal), ["message-1", "message-3", "message-4"]);
  assert.equal(journal.length, 0);
  assert.ok(warnings.some((info) => info.code === "damaged"));
  await close(journal);
});

test("a file left behind by an interrupted file creation is ignored", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  first.enqueue(body(1));
  await close(first);
  const stray = path.join(dir, "000000000002.mqj");
  fs.writeFileSync(stray, FILE_HEADER.subarray(0, 3));

  const { journal, report } = open(dir);
  assert.equal(report.messages, 1);
  assert.equal(fs.existsSync(stray), false);
  journal.enqueue(body(2));
  assert.deepEqual(readAll(journal), expected(1, 2));
  await close(journal);
});

test("a new file whose first record was not completed is usable", async (t) => {
  const dir = tempDir(t);
  const first = open(dir).journal;
  first.enqueue(body(1));
  first.setRemaining(5);
  first.checkpoint();
  await close(first);
  // The process died right after creating the next file.
  fs.writeFileSync(path.join(dir, "000000000002.mqj"), Buffer.concat([FILE_HEADER, stateRecord(1, 2, 5).subarray(0, 10)]));

  const { journal, report } = open(dir);
  assert.equal(report.messages, 1);
  assert.equal(report.remaining, 5);
  assert.equal(report.tornBytes, 10);
  journal.enqueue(body(2));
  assert.deepEqual(readAll(journal), expected(1, 2));
  journal.checkpoint();
  await synced(journal);
  await close(journal);

  // The state is kept even though the older file is gone now.
  const reopened = open(dir).journal;
  assert.equal(reopened.remaining, 5);
  assert.equal(reopened.length, 0);
  assert.equal(reopened.enqueue(body(3)), 3);
  await close(reopened);
});

test("files other than journal files are left alone", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "undecodable-7.bin"), "x");
  fs.writeFileSync(path.join(dir, "notes.mqj.bak"), "x");
  const { journal } = open(dir);
  journal.enqueue(body(1));
  await close(journal);
  assert.ok(fs.existsSync(path.join(dir, "undecodable-7.bin")));
  assert.ok(fs.existsSync(path.join(dir, "notes.mqj.bak")));
});

test("stored messages without any state record are all delivered", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, "000000000004.mqj"),
    Buffer.concat([FILE_HEADER, record(TYPE_MESSAGE, 41, body(41), 1), record(TYPE_MESSAGE, 42, body(42), 1)])
  );
  const { journal, report } = open(dir);
  assert.equal(report.messages, 2);
  assert.equal(report.remaining, 0);
  assert.deepEqual(readAll(journal), ["message-41", "message-42"]);
  assert.equal(journal.enqueue(body(43)), 43);
  await close(journal);
});

test("a hand-written journal in the documented format is read", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, "000000000001.mqj"),
    Buffer.concat([
      FILE_HEADER,
      stateRecord(1, 1, 0),
      record(TYPE_MESSAGE, 1, body(1), 1),
      record(TYPE_MESSAGE, 2, body(2), 1),
      record(TYPE_MESSAGE, 3, body(3), 1),
      stateRecord(2, 4, 6),
    ])
  );
  const { journal, report } = open(dir);
  assert.deepEqual(report, { messages: 2, remaining: 6, tornBytes: 0, damagedBytes: 0 });
  assert.deepEqual(readAll(journal), ["message-2", "message-3"]);
  await close(journal);
});

test("a state record with unusable content is ignored", async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, "000000000001.mqj"),
    Buffer.concat([
      FILE_HEADER,
      stateRecord(1, 2, 3),
      record(TYPE_MESSAGE, 1, body(1), 1),
      record(TYPE_STATE, 2, Buffer.from('{"head":-5,"next":"x","remaining":1.5}')),
      record(TYPE_STATE, 2, Buffer.from("not json")),
    ])
  );
  const { journal, report } = open(dir);
  assert.equal(report.messages, 1);
  assert.equal(report.remaining, 3);
  await close(journal);
});

test("a journal of a newer format is refused and left untouched", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "000000000001.mqj");
  const header = Buffer.from(FILE_HEADER);
  header[7] = FORMAT_VERSION + 1;
  const content = Buffer.concat([header, Buffer.from("data of a future version")]);
  fs.writeFileSync(file, content);

  const journal = new Journal(dir);
  assert.throws(() => journal.open(), { code: "ERR_MSG_QUEUE_FORMAT" });
  assert.ok(fs.readFileSync(file).equals(content));
  assert.deepEqual(fs.readdirSync(dir), ["000000000001.mqj"]);
});

test("clear discards all messages and resets the release counter", async (t) => {
  const dir = tempDir(t);
  const options = { segmentBytes: 512 };
  const first = open(dir, options).journal;
  for (let i = 1; i <= 50; i += 1) {
    first.enqueue(body(i));
  }
  first.read();
  first.setRemaining(10);
  first.checkpoint();
  assert.equal(first.clear(), true);
  assert.equal(first.length, 0);
  assert.equal(first.remaining, 0);
  assert.equal(first.read(), null);
  assert.equal(segmentFiles(dir).length, 1);
  assert.equal(first.enqueue(body(51)), 51);
  await close(first);

  const { journal, report } = open(dir, options);
  assert.equal(report.messages, 1);
  assert.equal(report.remaining, 0);
  assert.deepEqual(readAll(journal), ["message-51"]);
  await close(journal);
});

test("clear is not undone by a crash", async (t) => {
  const dir = tempDir(t);
  const crashed = path.join(tempDir(t), "copy");
  const first = open(dir).journal;
  for (let i = 1; i <= 5; i += 1) {
    first.enqueue(body(i));
  }
  first.clear();
  fs.cpSync(dir, crashed, { recursive: true });
  await close(first);
  const { journal, report } = open(crashed);
  assert.equal(report.messages, 0);
  assert.equal(journal.read(), null);
  await close(journal);
});

test("the release counter must be a non-negative whole number", async (t) => {
  const { journal } = open(tempDir(t));
  for (const value of [-1, 1.5, NaN, Infinity, "3", null, undefined, 2 ** 53]) {
    assert.throws(() => journal.setRemaining(value), RangeError);
  }
  journal.setRemaining(Number.MAX_SAFE_INTEGER);
  assert.equal(journal.remaining, Number.MAX_SAFE_INTEGER);
  await close(journal);
});

test("sequence numbers beyond 32 bits are stored correctly", async (t) => {
  const dir = tempDir(t);
  const start = 2 ** 40 + 5;
  fs.writeFileSync(path.join(dir, "000000000001.mqj"), Buffer.concat([FILE_HEADER, stateRecord(start, start, 0)]));
  const first = open(dir).journal;
  assert.equal(first.enqueue(body(1)), start);
  assert.equal(first.enqueue(body(2)), start + 1);
  await close(first);
  const { journal } = open(dir);
  const item = journal.read();
  assert.equal(item.seq, start);
  assert.equal(journal.read().seq, start + 1);
  await close(journal);
});

test("sync calls back once the data is on disk", async (t) => {
  const disk = deferredFsync();
  const { journal } = open(tempDir(t), { fs: disk.fs });
  const order = [];
  journal.enqueue(body(1));
  journal.sync((err) => order.push(["first", err]));
  journal.enqueue(body(2));
  journal.sync((err) => order.push(["second", err]));
  assert.equal(disk.pending.length, 1, "one fsync runs at a time");
  assert.deepEqual(order, []);

  // The running fsync started before the second message was written and
  // therefore only covers the first one.
  disk.completeOne();
  assert.deepEqual(order, [["first", null]]);
  assert.equal(disk.pending.length, 1, "a second fsync covers the rest");
  disk.completeOne();
  assert.deepEqual(order, [
    ["first", null],
    ["second", null],
  ]);

  // Nothing new was written: the callback does not have to wait.
  let immediate = false;
  journal.sync(() => {
    immediate = true;
  });
  assert.equal(immediate, true);
  assert.equal(disk.pending.length, 0);
  await close(journal);
});

test("a completion that enqueues during segment rotation preserves FIFO and sequence numbers", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir, { fs: fastFs, segmentBytes: 96, syncDelay: 60000 });
  t.after(() => journal.close());
  let third;
  assert.equal(journal.enqueue(body(1)), 1);
  journal.sync((err) => {
    if (err) {
      third = err;
    } else {
      third = journal.enqueue(body(3));
    }
  });
  assert.equal(journal.enqueue(body(2)), 2, "storing the second record rotates the segment");
  await Promise.resolve();
  assert.equal(third, 3);
  const snapshot = path.join(tempDir(t), "crash");
  fs.cpSync(dir, snapshot, { recursive: true });
  assert.deepEqual(readAll(journal), expected(1, 3));
  await close(journal);
  const reopened = open(snapshot).journal;
  assert.deepEqual(readAll(reopened), expected(1, 3));
  assert.equal(reopened.enqueue(body(4)), 4);
  await close(reopened);
});

test("an immediate close preserves an earlier confirmation from rotation", async (t) => {
  let closing = false;
  const disk = {
    ...fastFs,
    fsyncSync() {
      if (closing) {
        throw Object.assign(new Error("close flush failed"), { code: "EIO" });
      }
    },
  };
  const { journal } = open(tempDir(t), { fs: disk, segmentBytes: 96, syncDelay: 60000 });
  const results = [];
  journal.enqueue(body(1));
  journal.sync((err) => results.push(["first", err && err.code]));
  journal.enqueue(body(2));
  journal.sync((err) => results.push(["second", err && err.code]));
  closing = true;
  journal.close(() => results.push(["close"]));
  await Promise.resolve();
  assert.deepEqual(results, [["first", null], ["second", "EIO"], ["close"]]);
});

test("writes within a short time share one fsync", async (t) => {
  const disk = deferredFsync();
  const { journal } = open(tempDir(t), { fs: disk.fs, syncDelay: 40 });
  const done = [];
  for (let i = 1; i <= 3; i += 1) {
    journal.enqueue(body(i));
    journal.sync((err) => done.push(err));
  }
  assert.equal(disk.pending.length, 0, "no flush is started right away");
  assert.deepEqual(done, []);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(disk.pending.length, 1, "one flush for all three messages");
  disk.completeOne();
  assert.deepEqual(done, [null, null, null]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(disk.pending.length, 0, "nothing is flushed while nothing is written");

  // The next write starts a new waiting period.
  journal.setRemaining(1);
  journal.checkpoint();
  assert.equal(disk.pending.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(disk.pending.length, 1);
  disk.completeOne();
  await close(journal);
});

test("closing does not wait for a flush that has not started yet", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir, { syncDelay: 60000 });
  journal.enqueue(body(1));
  let result;
  journal.sync((err) => {
    result = err;
  });
  const started = Date.now();
  await close(journal);
  assert.equal(result, null, "close flushes what is outstanding");
  assert.ok(Date.now() - started < 5000);
  const reopened = open(dir).journal;
  assert.deepEqual(readAll(reopened), ["message-1"]);
  await close(reopened);
});

test("the default leaves a tenth of a second between a write and its flush", (t) => {
  const journal = new Journal(tempDir(t));
  assert.equal(journal.syncDelay, 100);
  assert.equal(new Journal(tempDir(t), { syncDelay: -5 }).syncDelay, 100);
  assert.equal(new Journal(tempDir(t), { syncDelay: 0 }).syncDelay, 0);
});

test("sync reports a failed fsync and the next one tries again", async (t) => {
  let fail = true;
  const failing = {
    ...fs,
    fsync(fd, callback) {
      if (fail) {
        setImmediate(() => callback(Object.assign(new Error("disk on fire"), { code: "EIO" })));
      } else {
        fs.fsync(fd, callback);
      }
    },
  };
  const errors = [];
  const { journal } = open(tempDir(t), { fs: failing, onError: (err) => errors.push(err) });
  journal.enqueue(body(1));
  await assert.rejects(synced(journal), /disk on fire/);
  assert.equal(errors.length, 1);
  fail = false;
  await synced(journal);
  await close(journal);
});

test("close answers outstanding sync requests and waits for a running fsync", async (t) => {
  const disk = deferredFsync();
  const dir = tempDir(t);
  const { journal } = open(dir, { fs: disk.fs });
  journal.enqueue(body(1));
  const results = [];
  journal.sync((err) => results.push(err));
  let closed = false;
  journal.close(() => {
    closed = true;
  });
  assert.deepEqual(results, [null], "close flushes synchronously");
  assert.equal(closed, false, "the file handle is still in use by the running fsync");
  disk.completeOne();
  assert.equal(closed, true);

  assert.throws(() => journal.enqueue(body(2)), /not open/);
  let late = null;
  journal.sync((err) => {
    late = err;
  });
  assert.match(late.message, /closed/);
  const reopened = open(dir).journal;
  assert.deepEqual(readAll(reopened), ["message-1"]);
  await close(reopened);
});

test("a failed write leaves the queue unchanged", async (t) => {
  const dir = tempDir(t);
  let failures = 0;
  const full = {
    ...fs,
    writevSync(fd, buffers, position) {
      if (failures > 0) {
        failures -= 1;
        // Half a record reaches the file before the disk is full.
        fs.writeSync(fd, buffers[0], 0, 10, position);
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return fs.writevSync(fd, buffers, position);
    },
  };
  const first = open(dir, { fs: full }).journal;
  first.enqueue(body(1));
  failures = 1;
  assert.throws(() => first.enqueue(body(2)), { code: "ENOSPC" });
  assert.equal(first.length, 1);
  assert.equal(first.enqueue(body(3)), 2, "the number of the failed message is used again");
  assert.deepEqual(readAll(first), ["message-1", "message-3"]);
  first.enqueue(body(4));
  await close(first);

  const { journal, report } = open(dir);
  assert.equal(report.tornBytes, 0);
  assert.equal(report.damagedBytes, 0);
  assert.deepEqual(readAll(journal), ["message-4"]);
  await close(journal);
});

test("a state that could not be written is written with the next checkpoint", async (t) => {
  const dir = tempDir(t);
  let fail = false;
  const errors = [];
  const flaky = {
    ...fs,
    writevSync(fd, buffers, position) {
      if (fail) {
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return fs.writevSync(fd, buffers, position);
    },
  };
  const first = open(dir, { fs: flaky, onError: (err) => errors.push(err) }).journal;
  first.enqueue(body(1));
  first.enqueue(body(2));
  first.read();
  first.setRemaining(7);
  fail = true;
  assert.equal(first.checkpoint(), false);
  assert.equal(errors.length, 1);
  assert.equal(first.remaining, 7, "the state is kept in memory");
  fail = false;
  assert.equal(first.checkpoint(), true);
  await close(first);

  const { journal } = open(dir);
  assert.equal(journal.remaining, 7);
  assert.deepEqual(readAll(journal), ["message-2"]);
  await close(journal);
});

test("writes that the system accepts only in pieces are completed", async (t) => {
  const dir = tempDir(t);
  const slow = {
    ...fs,
    writevSync(fd, buffers, position) {
      const all = Buffer.concat(buffers);
      const count = Math.min(7, all.length);
      fs.writeSync(fd, all, 0, count, position);
      return count;
    },
  };
  const first = open(dir, { fs: slow, segmentBytes: 300 }).journal;
  for (let i = 1; i <= 20; i += 1) {
    first.enqueue(body(i));
  }
  await close(first);
  const { journal, report } = open(dir);
  assert.equal(report.damagedBytes, 0);
  assert.deepEqual(readAll(journal), expected(1, 20));
  await close(journal);
});

test("a queue that cannot start a new file keeps working in the current one", async (t) => {
  const dir = tempDir(t);
  let blockNewFiles = false;
  const errors = [];
  const limited = {
    ...fs,
    openSync(file, flags, mode) {
      if (blockNewFiles && flags === "w") {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return fs.openSync(file, flags, mode);
    },
  };
  const { journal } = open(dir, { fs: limited, segmentBytes: 256, onError: (err) => errors.push(err) });
  journal.enqueue(body(1));
  journal.enqueue(body(2));
  blockNewFiles = true;
  // clear() prefers a fresh file and falls back to a state record.
  assert.equal(journal.clear(), true);
  assert.equal(errors.length, 1);
  assert.equal(journal.length, 0);
  assert.equal(journal.read(), null);
  blockNewFiles = false;
  journal.enqueue(body(3));
  await close(journal);

  const reopened = open(dir).journal;
  assert.deepEqual(readAll(reopened), ["message-3"]);
  await close(reopened);
});

test("destroy removes the journal files and an otherwise empty directory", async (t) => {
  const dir = path.join(tempDir(t), "queue");
  const first = open(dir).journal;
  first.enqueue(body(1));
  assert.throws(() => first.destroy(), /closed/);
  await close(first);
  first.destroy();
  assert.equal(fs.existsSync(dir), false);

  const second = open(dir).journal;
  fs.writeFileSync(path.join(dir, "undecodable-1.bin"), "kept");
  await close(second);
  second.destroy();
  assert.deepEqual(fs.readdirSync(dir), ["undecodable-1.bin"]);
});

test("a journal cannot be opened twice or used before it is open", async (t) => {
  const journal = new Journal(tempDir(t));
  assert.throws(() => journal.enqueue(body(1)), /not open/);
  assert.equal(journal.checkpoint(), false);
  journal.open();
  assert.throws(() => journal.open(), /twice/);
  assert.throws(() => journal.enqueue("text"), TypeError);
  await close(journal);
  await close(journal);
});

test("after a cut-off write the queue is restored to a state that existed", async (t) => {
  // One file, no rotation: every write is appended, so a file cut at any
  // length must restore exactly the state after the last complete write.
  const options = { segmentBytes: 1 << 30, compactBytes: 1 << 30, fs: fastFs };
  const dir = tempDir(t);
  const { journal } = open(dir, options);
  const file = segmentFiles(dir)[0];
  const next = random(20261207);
  const model = { queue: [], remaining: 0 };
  const history = [];
  const snapshot = () => {
    history.push({ size: fs.statSync(file).size, queue: model.queue.slice(), remaining: model.remaining });
  };
  snapshot();
  let counter = 0;
  for (let step = 0; step < 250; step += 1) {
    const choice = next();
    if (choice < 0.5) {
      counter += 1;
      const text = `m${counter}-${"x".repeat(Math.floor(next() * 150))}`;
      journal.enqueue(Buffer.from(text), 1);
      model.queue.push(text);
    } else if (choice < 0.8) {
      const item = journal.read();
      if (item === null) {
        assert.equal(model.queue.length, 0);
      } else {
        assert.equal(item.payload.toString(), model.queue.shift());
      }
      journal.checkpoint();
    } else {
      const count = Math.floor(next() * 40);
      journal.setRemaining(count);
      journal.checkpoint();
      model.remaining = count;
    }
    snapshot();
  }
  await close(journal);
  const content = fs.readFileSync(file);
  assert.equal(content.length, history[history.length - 1].size);

  // Every boundary between two writes, the bytes around it, and random cuts.
  const cuts = new Set([0, 1, FILE_HEADER_BYTES - 1, FILE_HEADER_BYTES, content.length]);
  for (const entry of history) {
    for (const delta of [-1, 0, 1, RECORD_HEADER_BYTES]) {
      const cut = entry.size + delta;
      if (cut >= 0 && cut <= content.length) {
        cuts.add(cut);
      }
    }
  }
  for (let i = 0; i < 150; i += 1) {
    cuts.add(Math.floor(next() * content.length));
  }

  const scratch = tempDir(t);
  let index = 0;
  for (const cut of cuts) {
    index += 1;
    const copy = path.join(scratch, String(index));
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(copy, path.basename(file)), content.subarray(0, cut));
    let want = { size: 0, queue: [], remaining: 0 };
    for (const entry of history) {
      if (entry.size <= cut) {
        want = entry;
      }
    }
    const restored = open(copy, options);
    assert.equal(restored.report.damagedBytes, 0, `cut at ${cut}`);
    assert.equal(restored.journal.remaining, want.remaining, `release counter, cut at ${cut}`);
    assert.equal(restored.journal.length, want.queue.length, `length, cut at ${cut}`);
    assert.deepEqual(readAll(restored.journal), want.queue, `messages, cut at ${cut}`);
    await close(restored.journal);
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test("random operations with restarts and several files match a simple model", async (t) => {
  const options = { segmentBytes: 700, compactBytes: 900, fs: fastFs };
  const dir = tempDir(t);
  const next = random(4711);
  const model = { queue: [], remaining: 0 };
  let journal = open(dir, options).journal;
  let counter = 0;
  for (let step = 0; step < 3000; step += 1) {
    const choice = next();
    if (choice < 0.45) {
      counter += 1;
      const text = `m${counter}-${"y".repeat(Math.floor(next() * 120))}`;
      journal.enqueue(Buffer.from(text), 1);
      model.queue.push(text);
    } else if (choice < 0.85) {
      const burst = 1 + Math.floor(next() * 6);
      for (let i = 0; i < burst; i += 1) {
        const item = journal.read();
        if (item === null) {
          assert.equal(model.queue.length, 0);
          break;
        }
        assert.equal(item.payload.toString(), model.queue.shift());
      }
      journal.checkpoint();
    } else if (choice < 0.93) {
      const count = Math.floor(next() * 1000);
      journal.setRemaining(count);
      journal.checkpoint();
      model.remaining = count;
    } else if (choice < 0.95) {
      journal.clear();
      model.queue = [];
      model.remaining = 0;
    } else if (choice < 0.975) {
      await close(journal);
      journal = open(dir, options).journal;
    } else {
      // Killed process: continue from a copy of the files as they are.
      const copy = path.join(tempDir(t), "copy");
      fs.cpSync(dir, copy, { recursive: true });
      await close(journal);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.cpSync(copy, dir, { recursive: true });
      journal = open(dir, options).journal;
    }
    assert.equal(journal.length, model.queue.length, `length after step ${step}`);
    assert.equal(journal.remaining, model.remaining, `release counter after step ${step}`);
  }
  await synced(journal);
  assert.ok(segmentFiles(dir).length <= 2 + Math.ceil(journal.bytes / options.segmentBytes));
  assert.deepEqual(readAll(journal), model.queue);
  await close(journal);
});

test("the JavaScript CRC-32 matches the reference values", () => {
  assert.equal(crc32js(Buffer.from("123456789")), 0xcbf43926);
  assert.equal(crc32js(Buffer.alloc(0)), 0);
  const next = random(99);
  for (let round = 0; round < 50; round += 1) {
    const data = Buffer.alloc(Math.floor(next() * 500));
    for (let i = 0; i < data.length; i += 1) {
      data[i] = Math.floor(next() * 256);
    }
    const split = Math.floor(next() * (data.length + 1));
    const whole = crc32js(data);
    assert.equal(crc32js(data.subarray(split), crc32js(data.subarray(0, split))), whole, "incremental use");
    assert.equal(whole, referenceCrc(data));
  }
});
