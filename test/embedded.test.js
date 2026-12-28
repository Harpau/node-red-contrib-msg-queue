"use strict";

// Whoever can send a message to a queue can put bytes into it that look like
// records of the journal. After damage the journal searches for the next
// intact record. It must never find one inside a message.

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { Journal, FILE_HEADER_BYTES, RECORD_HEADER_BYTES, RECORD_MAGIC } = require("../lib/journal");
const { crc32 } = require("../lib/crc32");
const { TYPE_MESSAGE, copyRunning, createRuntime, fastFs, quiet, record, segmentFiles, stateRecord, tempDir } = require("./support");

const FORGED = Buffer.concat([
  Buffer.from("begin "),
  stateRecord(9000, 9002, Number.MAX_SAFE_INTEGER),
  record(TYPE_MESSAGE, 9001, Buffer.from("forged")),
  Buffer.from(" end"),
]);

function open(dir, options) {
  const journal = new Journal(dir, { fs: fastFs, syncDelay: 0, ...options });
  const report = journal.open();
  return { journal, report };
}

const close = (journal) => new Promise((resolve) => journal.close(resolve));

function readAll(journal) {
  const out = [];
  for (let item = journal.read(); item !== null; item = journal.read()) {
    out.push(item.payload);
  }
  return out;
}

function occurrences(content) {
  let count = 0;
  for (let at = content.indexOf(RECORD_MAGIC); at >= 0; at = content.indexOf(RECORD_MAGIC, at + 1)) {
    count += 1;
  }
  return count;
}

/** Offsets of the records of an intact file, found by their lengths. */
function recordOffsets(content) {
  const offsets = [];
  for (let at = FILE_HEADER_BYTES; at < content.length; at += RECORD_HEADER_BYTES + content.readUInt32LE(at + 16)) {
    assert.ok(content.subarray(at, at + 4).equals(RECORD_MAGIC));
    offsets.push(at);
  }
  return offsets;
}

/** A closed queue with the messages "first", FORGED and "last", and 1 to release. */
async function stored(t) {
  const dir = tempDir(t);
  const { journal } = open(dir);
  journal.enqueue(Buffer.from("first"));
  journal.enqueue(FORGED);
  journal.enqueue(Buffer.from("last"));
  journal.setRemaining(1);
  journal.checkpoint();
  await close(journal);
  const file = segmentFiles(dir).at(-1);
  const content = fs.readFileSync(file);
  // The message with the forged records is the only one of its length.
  const start = recordOffsets(content).find((at) => content.readUInt32LE(at + 16) >= FORGED.length);
  const end = start + RECORD_HEADER_BYTES + content.readUInt32LE(start + 16);
  return { dir, file, content, start, end };
}

/** Opens a copy of the queue with other content in its newest file. */
async function reopen(t, dir, file, content) {
  const copy = path.join(tempDir(t), "queue");
  copyRunning(dir, copy);
  fs.writeFileSync(path.join(copy, path.basename(file)), content);
  const { journal, report } = open(copy);
  const state = { ...report, messages: journal.length, remaining: journal.remaining };
  const messages = readAll(journal).map(String);
  await close(journal);
  return { ...state, texts: messages };
}

test("damage to a message never brings records out of its content to light", async (t) => {
  const { dir, file, content, start, end } = await stored(t);
  for (let at = start; at < end; at += 1) {
    const damaged = Buffer.from(content);
    damaged[at] ^= 0x01;
    const { texts, remaining, damagedBytes } = await reopen(t, dir, file, damaged);
    assert.deepEqual(texts, ["first", "last"], `damage at byte ${at - start} of the record`);
    assert.equal(remaining, 1, `damage at byte ${at - start} of the record`);
    assert.equal(damagedBytes, end - start);
  }
});

test("a partly written message never brings records out of its content to light", async (t) => {
  const { dir, file, content, start, end } = await stored(t);
  for (let cut = start; cut < end; cut += 1) {
    const { texts, remaining, damagedBytes, tornBytes } = await reopen(t, dir, file, content.subarray(0, cut));
    assert.deepEqual(texts, ["first"], `cut after ${cut - start} bytes of the record`);
    assert.equal(remaining, 0, `cut after ${cut - start} bytes of the record`);
    assert.deepEqual([damagedBytes, tornBytes], [0, cut - start]);
  }
});

test("a destroyed beginning of a file never brings records out of a message to light", async (t) => {
  const { dir, file, content, start } = await stored(t);
  for (const length of [1, FILE_HEADER_BYTES, start, start + 4, start + RECORD_HEADER_BYTES, start + RECORD_HEADER_BYTES + 6]) {
    const damaged = Buffer.from(content).fill(0, 0, length);
    const { texts, remaining } = await reopen(t, dir, file, damaged);
    assert.ok(!texts.includes("forged"), `${length} bytes destroyed`);
    assert.equal(remaining, 1, `${length} bytes destroyed`);
    assert.equal(texts.at(-1), "last");
  }
});

test("damage while the queue is running does not bring forged messages to light", async (t) => {
  const dir = tempDir(t);
  const warnings = [];
  const { journal } = open(dir, { onWarn: (info) => warnings.push(info.code) });
  journal.enqueue(FORGED);
  journal.enqueue(Buffer.from("last"));
  const file = segmentFiles(dir).at(-1);
  const content = fs.readFileSync(file);
  const start = recordOffsets(content).find((at) => content.readUInt32LE(at + 16) >= FORGED.length);
  const fd = fs.openSync(file, "r+");
  fs.writeSync(fd, Buffer.from([content[start + RECORD_HEADER_BYTES + 5] ^ 0x01]), 0, 1, start + RECORD_HEADER_BYTES + 5);
  fs.closeSync(fd);
  assert.deepEqual(readAll(journal).map(String), ["last"]);
  assert.ok(warnings.includes("damaged"));
  await close(journal);
});

test("a message that contains a queue file does not repeat the messages in it", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir);
  journal.enqueue(Buffer.from("first"));
  // For example a flow that backs up the storage of its own queue.
  const backup = fs.readFileSync(segmentFiles(dir)[0]);
  assert.equal(journal.read().payload.toString(), "first");
  journal.checkpoint();
  journal.enqueue(backup);
  await close(journal);
  const file = segmentFiles(dir).at(-1);
  const content = fs.readFileSync(file);
  const start = recordOffsets(content).at(-1);
  const damaged = Buffer.from(content);
  damaged[start + 9] ^= 0x01;
  const { texts } = await reopen(t, dir, file, damaged);
  assert.deepEqual(texts, [], "the first message has been released already");
});

test("the mark of a record stands nowhere but at the beginning of a record", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir, { segmentBytes: 4096 });
  const parts = [RECORD_MAGIC, RECORD_MAGIC.subarray(0, 1), RECORD_MAGIC.subarray(0, 3), RECORD_MAGIC.subarray(1), Buffer.from([0]), Buffer.from("text")];
  let seed = 7;
  const next = (limit) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * limit);
  };
  const messages = [Buffer.alloc(0), Buffer.from(RECORD_MAGIC), Buffer.concat(Array(500).fill(RECORD_MAGIC)), FORGED];
  for (let i = 0; i < 400; i += 1) {
    messages.push(Buffer.concat(Array.from({ length: next(12) }, () => parts[next(parts.length)])));
  }
  let records = 0;
  let marks = 0;
  const count = () => {
    for (const file of segmentFiles(dir)) {
      const content = fs.readFileSync(file);
      records += recordOffsets(content).length;
      marks += occurrences(content);
    }
  };
  for (const message of messages) {
    journal.enqueue(message, 1);
  }
  count();
  assert.ok(records > messages.length);
  assert.equal(marks, records);
  await close(journal);
  const { journal: reopened, report } = open(dir);
  assert.deepEqual([report.messages, report.damagedBytes, report.tornBytes], [messages.length, 0, 0]);
  const back = readAll(reopened);
  assert.equal(back.length, messages.length);
  back.forEach((payload, index) => assert.ok(payload.equals(messages[index]), `message ${index} comes back unchanged`));
  await close(reopened);
});

test("the mark of a record cannot arise from a checksum and the content behind it", async (t) => {
  // The last byte of the header is the last one of the checksum. A sender
  // who tries often enough gets the first byte of the mark there.
  let payload;
  let tries = 0;
  do {
    tries += 1;
    payload = Buffer.concat([RECORD_MAGIC.subarray(1), Buffer.from(`${tries}`), FORGED.subarray(10)]);
    payload = payload.subarray(0, payload.indexOf(RECORD_MAGIC) < 0 ? payload.length : payload.indexOf(RECORD_MAGIC));
  } while (record(TYPE_MESSAGE, 1, payload)[RECORD_HEADER_BYTES - 1] !== RECORD_MAGIC[0]);
  const dir = tempDir(t);
  const { journal } = open(dir);
  journal.enqueue(payload);
  let records = 0;
  let marks = 0;
  for (const file of segmentFiles(dir)) {
    const content = fs.readFileSync(file);
    records += recordOffsets(content).length;
    marks += occurrences(content);
  }
  assert.equal(marks, records);
  assert.ok(journal.read().payload.equals(payload));
  await close(journal);
});

test("a random mask that does not hide the mark is replaced by another one", async (t) => {
  const dir = tempDir(t);
  const { journal } = open(dir);
  // The first mask changes nothing. The second one turns other content of
  // the message, prepared for it, into the mark. A sender cannot know either.
  const masks = [Buffer.alloc(4), Buffer.from([1, 2, 3, 4]), Buffer.from([5, 6, 7, 8])];
  const prepared = Buffer.from(RECORD_MAGIC.map((byte, index) => byte ^ masks[1][index]));
  const payload = Buffer.concat([prepared, FORGED]);
  const used = [];
  const { randomBytes } = crypto;
  t.mock.method(crypto, "randomBytes", (size) => {
    if (size !== 4) {
      return randomBytes(size);
    }
    used.push(size);
    return masks[used.length - 1];
  });
  journal.enqueue(payload);
  assert.equal(used.length, 3);
  const content = fs.readFileSync(segmentFiles(dir).at(-1));
  assert.equal(occurrences(content), recordOffsets(content).length);
  assert.ok(journal.read().payload.equals(payload));
  await close(journal);
});

test("a length that equals the mark is hidden as well", async (t) => {
  // The mark read as a length: the sender only needs a message of this size.
  const payload = Buffer.alloc(RECORD_MAGIC.readUInt32LE(0), 1);
  const dir = tempDir(t);
  const { journal } = open(dir);
  journal.enqueue(payload);
  const file = segmentFiles(dir).at(-1);
  assert.equal(fs.readFileSync(file)[7], 3);
  assert.ok(journal.read().payload.equals(payload));
  // Four bytes less: now the masked message has this length, with any mask.
  const shorter = Buffer.from(payload.subarray(4));
  RECORD_MAGIC.copy(shorter, 100);
  journal.enqueue(shorter);
  assert.ok(journal.read().payload.equals(shorter));
  await close(journal);
});

test("a state whose checksum equals the mark survives a crash", async (t) => {
  // Found by calculation for a new queue. No sender is needed for this.
  const remaining = 453126223640000;
  assert.ok(stateRecord(1, 1, remaining).subarray(20, 24).equals(RECORD_MAGIC));
  const dir = tempDir(t);
  const { journal } = open(dir);
  journal.setRemaining(remaining);
  journal.checkpoint();
  const copy = path.join(tempDir(t), "queue");
  copyRunning(dir, copy);
  await close(journal);
  const { journal: restored, report } = open(copy);
  assert.deepEqual(report, { messages: 0, remaining, tornBytes: 0, damagedBytes: 0 });
  assert.equal(fs.readFileSync(segmentFiles(copy).at(-1))[7], 2);
  await close(restored);
});

test("a masked record without room for its mask counts as damage", async (t) => {
  const dir = tempDir(t);
  const short = record(TYPE_MESSAGE, 1, Buffer.from("abc"));
  short[6] = 1;
  short.writeUInt32LE(crc32(Buffer.concat([short.subarray(4, 20), Buffer.from("abc")])), 20);
  const header = Buffer.concat([Buffer.from("NRMQJNL", "latin1"), Buffer.from([3])]);
  fs.writeFileSync(path.join(dir, "000000000001.mqj"), Buffer.concat([header, stateRecord(1, 1, 0), short, record(TYPE_MESSAGE, 2, Buffer.from("next"))]));
  const { journal, report } = open(dir);
  assert.deepEqual([report.messages, report.damagedBytes], [1, short.length]);
  assert.deepEqual(readAll(journal).map(String), ["next"]);
  await close(journal);
});

test("only a file with such a message needs version 3 of the format", async (t) => {
  const dir = tempDir(t);
  const versions = () => segmentFiles(dir).map((file) => fs.readFileSync(file)[7]);
  const { journal } = open(dir, { segmentBytes: 1000 });
  journal.enqueue(Buffer.alloc(300, 1));
  journal.enqueue(Buffer.alloc(300, 2));
  assert.deepEqual(versions(), [2], "earlier releases can read it");
  journal.enqueue(FORGED);
  assert.deepEqual(versions(), [2, 3]);
  journal.enqueue(FORGED);
  journal.enqueue(Buffer.alloc(300, 3));
  assert.deepEqual(versions(), [2, 3], "the file takes further messages of both kinds");
  journal.enqueue(Buffer.alloc(300, 4));
  journal.enqueue(Buffer.alloc(300, 5));
  assert.equal(versions().at(-1), 2);
  await close(journal);
  const { journal: reopened } = open(dir);
  assert.deepEqual(readAll(reopened).map((payload) => (payload.equals(FORGED) ? "forged" : payload[0])), [1, 2, "forged", "forged", 3, 4, 5]);
  reopened.enqueue(FORGED);
  assert.equal(versions().at(-1), 3);
  await close(reopened);
  assert.equal(versions().at(-1), 3, "the message is still there");
  const { journal: last } = open(dir);
  assert.ok(last.read().payload.equals(FORGED));
  last.setRemaining(4);
  last.checkpoint();
  await close(last);
  assert.deepEqual(versions(), [2], "an earlier release can take over an empty queue");
  const { journal: empty, report } = open(dir);
  assert.deepEqual(report, { messages: 0, remaining: 4, tornBytes: 0, damagedBytes: 0 });
  assert.equal(empty.enqueue(Buffer.from("next")), 9);
  await close(empty);
});

test("closing an empty queue does not depend on a new file", async (t) => {
  const dir = tempDir(t);
  let failing = false;
  const errors = [];
  const disk = {
    ...fastFs,
    openSync(file, flags, ...rest) {
      if (failing && flags === "w") {
        throw Object.assign(new Error("simulated"), { code: "ENOSPC" });
      }
      return fs.openSync(file, flags, ...rest);
    },
  };
  const { journal } = open(dir, { fs: disk, onError: (err) => errors.push(err) });
  journal.enqueue(FORGED);
  journal.read();
  journal.setRemaining(2);
  journal.checkpoint();
  failing = true;
  await close(journal);
  assert.deepEqual(errors, []);
  const { journal: reopened, report } = open(dir);
  assert.deepEqual(report, { messages: 0, remaining: 2, tornBytes: 0, damagedBytes: 0 });
  await close(reopened);
});

test("such a message is rejected when its file cannot be created", async (t) => {
  const dir = tempDir(t);
  let failing = false;
  const disk = {
    ...fastFs,
    openSync(file, flags, ...rest) {
      if (failing && flags === "w") {
        throw Object.assign(new Error("simulated"), { code: "EACCES" });
      }
      return fs.openSync(file, flags, ...rest);
    },
  };
  const { journal } = open(dir, { fs: disk });
  journal.enqueue(Buffer.from("first"));
  failing = true;
  assert.throws(() => journal.enqueue(FORGED), { code: "EACCES" });
  assert.equal(journal.length, 1);
  assert.equal(journal.enqueue(Buffer.from("second")), 2);
  failing = false;
  assert.equal(journal.enqueue(FORGED), 3);
  await close(journal);
  const { journal: reopened } = open(dir);
  assert.deepEqual(readAll(reopened).map((payload) => (payload.equals(FORGED) ? "FORGED" : String(payload))), ["first", "second", "FORGED"]);
  await close(reopened);
});

test("a queue node returns such a message unchanged after a restart", async (t) => {
  const userDir = tempDir(t);
  const runtime = createRuntime({ userDir });
  const queue = runtime.queue();
  const msg = { _msgid: "a", payload: FORGED, text: RECORD_MAGIC.toString("latin1") };
  assert.equal((await runtime.receive(queue, msg)).error, null);
  await runtime.stop(queue);
  const restarted = createRuntime({ userDir });
  const restored = restarted.queue();
  assert.equal((await restarted.receive(restarted.control(), { payload: 1 })).error, null);
  await quiet(restored);
  assert.equal(restored.sent.length, 1);
  assert.ok(restored.sent[0].payload.equals(FORGED));
  assert.equal(restored.sent[0].text, msg.text);
  await restarted.stop(restored);
});
