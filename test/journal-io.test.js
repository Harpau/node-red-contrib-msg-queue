"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const v8 = require("node:v8");

const { Journal } = require("../lib/journal");
const { fastFs, segmentFiles, tempDir } = require("./support");

function ioError() {
  return Object.assign(new Error("simulated flush error"), { code: "EIO" });
}

test("a write during a failing fsync gets its own flush without another input", (t) => {
  const pending = [];
  const journal = new Journal(tempDir(t), {
    fs: { ...fastFs, fsync: (fd, cb) => pending.push(cb) },
    syncDelay: 0,
  });
  journal.open();
  const results = [];
  journal.enqueue(Buffer.from("first"));
  journal.sync((err) => results.push(["first", err && err.code]));
  journal.enqueue(Buffer.from("second"));
  journal.sync((err) => results.push(["second", err && err.code]));
  assert.equal(pending.length, 1);
  pending.shift()(ioError());
  assert.deepEqual(results, [["first", "EIO"]]);
  assert.equal(pending.length, 1, "the newer write gets a flush of its own");
  pending.shift()(null);
  journal.close();
  assert.deepEqual(results, [["first", "EIO"], ["second", null]]);
  assert.equal(pending.length, 0);
});

test("rotation and close settle callbacks once while an older fsync is outstanding", async (t) => {
  const pending = [];
  const journal = new Journal(tempDir(t), {
    fs: { ...fastFs, fsync: (fd, cb) => pending.push(cb) },
    segmentBytes: 100,
    syncDelay: 0,
  });
  journal.open();
  const results = [];
  journal.enqueue(Buffer.alloc(80, 1));
  journal.sync((err) => results.push(["first", err]));
  journal.enqueue(Buffer.alloc(80, 2)); // Rotates and flushes the first segment.
  journal.sync((err) => results.push(["second", err]));
  pending.shift()(ioError());
  await Promise.resolve();
  assert.deepEqual(results, [["first", null]], "an older flush cannot undo the rotation's confirmation");
  assert.equal(pending.length, 1);
  let closed = false;
  journal.close(() => {
    closed = true;
  });
  assert.equal(closed, false);
  pending.shift()(ioError());
  assert.equal(closed, true);
  assert.deepEqual(results, [["first", null], ["second", null]]);
  assert.equal(pending.length, 0);
});

function trackedDisk(onFlush) {
  const paths = new Map();
  return {
    ...fastFs,
    openSync(file, flags, mode) {
      const fd = fs.openSync(file, flags, mode);
      paths.set(fd, file);
      return fd;
    },
    fsyncSync(fd) {
      onFlush(paths.get(fd), fs.fstatSync(fd).isDirectory());
    },
    closeSync(fd) {
      paths.delete(fd);
      fs.closeSync(fd);
    },
  };
}

test("creating a nested journal flushes every new directory entry on POSIX", { skip: process.platform === "win32" }, (t) => {
  const root = tempDir(t);
  const base = path.join(root, "store");
  const dir = path.join(base, "queue");
  const flushed = [];
  const disk = trackedDisk((file, isDir) => {
    if (isDir) {
      flushed.push(file);
    }
  });
  const journal = new Journal(dir, { fs: disk });
  journal.open();
  journal.close();
  for (const parent of [root, base, dir]) {
    assert.ok(flushed.includes(parent), `missing directory fsync for ${parent}`);
  }
});

test("a failed directory flush on first open or retry cannot confirm a store", { skip: process.platform === "win32" }, (t) => {
  const root = tempDir(t);
  const dir = path.join(root, "store", "queue");
  for (const failAt of [root, root, dir]) {
    const disk = trackedDisk((file, isDir) => {
      if (isDir && file === failAt) {
        throw ioError();
      }
    });
    const journal = new Journal(dir, { fs: disk });
    assert.throws(() => journal.open(), { code: "EIO" });
    assert.equal(journal.isOpen, false);
  }
  const recovered = new Journal(dir, { fs: fastFs });
  assert.equal(recovered.open().messages, 0);
  recovered.close();
});

// What the system answers where directories cannot be flushed: some network
// drives and shared folders of virtual machines.
const UNSUPPORTED = [
  ["fsync", "EINVAL"],
  ["fsync", "EBADF"],
  ["fsync", "ENOTSUP"],
  ["fsync", "EOPNOTSUPP"],
  ["fsync", "ENOSYS"],
  ["open", "EISDIR"],
  ["open", "EACCES"],
  ["open", "EPERM"],
];
for (const [call, code] of UNSUPPORTED) {
  test(`a file system that cannot flush directories (${call}: ${code}) does not stop the queue`, { skip: process.platform === "win32" }, async (t) => {
    const dir = path.join(tempDir(t), "store", "queue");
    const refuse = () => {
      throw Object.assign(new Error(`${code}: simulated`), { code });
    };
    const disk = trackedDisk((file, isDir) => isDir && call === "fsync" && refuse());
    const { openSync } = disk;
    disk.openSync = (file, flags, ...rest) => {
      if (call === "open" && flags === "r" && fs.statSync(file).isDirectory()) {
        refuse();
      }
      return openSync(file, flags, ...rest);
    };
    const warnings = [];
    const errors = [];
    const options = { fs: disk, segmentBytes: 100, syncDelay: 0, onWarn: (info) => warnings.push(info), onError: (err) => errors.push(err) };
    const journal = new Journal(dir, options);
    journal.open();
    for (let i = 1; i <= 4; i += 1) {
      journal.enqueue(Buffer.alloc(80, i));
    }
    assert.ok(segmentFiles(dir).length > 1, "new segments are created");
    await new Promise((resolve, reject) => {
      journal.sync((err) => (err ? reject(err) : resolve()));
    });
    assert.equal(journal.read().payload[0], 1);
    journal.checkpoint();
    journal.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, [{ code: "directory-sync", dir, error: `${code}: simulated` }], "one warning, however many directories");
    const reopened = new Journal(dir, options);
    assert.equal(reopened.open().messages, 3);
    reopened.close();
  });
}

test("failed directory or file fsync during rotation preserves the previous segment", (t) => {
  const dir = tempDir(t);
  let fail = "";
  const disk = trackedDisk((file, isDir) => {
    if ((isDir && fail === "directory" && file === dir) || (!isDir && fail === "file" && file.endsWith("000002.mqj"))) {
      throw ioError();
    }
  });
  const journal = new Journal(dir, { fs: disk, segmentBytes: 100, syncDelay: 60000 });
  journal.open();
  journal.enqueue(Buffer.alloc(80, 1));
  const [original] = segmentFiles(dir);
  const before = fs.readFileSync(original);
  for (fail of process.platform === "win32" ? ["file"] : ["file", "directory"]) {
    assert.throws(() => journal.enqueue(Buffer.alloc(80, 2)), { code: "EIO" });
    assert.equal(journal.length, 1);
    assert.deepEqual(segmentFiles(dir), [original]);
    assert.deepEqual(fs.readFileSync(original), before);
  }
  fail = "";
  assert.equal(journal.enqueue(Buffer.alloc(80, 2)), 2);
  // Not in t.after: that would run after the hook of tempDir, and Windows
  // does not delete the lock file of an open queue.
  journal.close();
});

test("a truncated middle header reports damage and preserves its neighbors", (t) => {
  const dir = tempDir(t);
  const first = new Journal(dir, { fs: fastFs, segmentBytes: 100 });
  first.open();
  for (let seq = 1; seq <= 5; seq += 1) {
    first.enqueue(Buffer.alloc(80, seq));
  }
  first.close();
  const files = segmentFiles(dir);
  assert.equal(files.length, 5);
  fs.truncateSync(files[1], 3);
  const recovered = new Journal(dir, { fs: fastFs });
  const report = recovered.open();
  assert.equal(report.damagedBytes, 3);
  assert.equal(report.tornBytes, 0);
  const values = [];
  while (recovered.length) {
    values.push(recovered.read().payload[0]);
  }
  assert.deepEqual(values, [1, 3, 4, 5]);
  recovered.close();
});

test("a future version prevents cleanup or truncation anywhere in the directory", (t) => {
  const dir = tempDir(t);
  const files = [1, 2, 3].map((id) => path.join(dir, `${String(id).padStart(12, "0")}.mqj`));
  const contents = [Buffer.from("NRM"), Buffer.from("NRMQJNL\x01broken tail", "latin1"), Buffer.from("NRMQJNL\x63future", "latin1")];
  files.forEach((file, index) => fs.writeFileSync(file, contents[index]));
  const journal = new Journal(dir, { fs: fastFs });
  assert.throws(() => journal.open(), { code: "ERR_MSG_QUEUE_FORMAT" });
  assert.deepEqual(segmentFiles(dir), files);
  assert.deepEqual(files.map((file) => fs.readFileSync(file)), contents);
});

test("format 1 records remain readable and new records use a format 2 segment", (t) => {
  const dir = tempDir(t);
  const legacy = fs.readFileSync(path.join(__dirname, "fixtures", "journal-v1.mqj"));
  const firstFile = path.join(dir, "000000000001.mqj");
  fs.writeFileSync(firstFile, legacy);
  const disk = trackedDisk((file) => {
    if (file.endsWith("000002.mqj")) {
      throw ioError();
    }
  });
  const broken = new Journal(dir, { fs: disk });
  assert.throws(() => broken.open(), { code: "EIO" });
  assert.equal(broken.isOpen, false, "writing v2 data into the v1 file is impossible");
  assert.deepEqual(segmentFiles(dir), [firstFile]);
  assert.deepEqual(fs.readFileSync(firstFile), legacy);
  const journal = new Journal(dir, { fs: fastFs });
  const report = journal.open();
  assert.equal(report.messages, 2);
  assert.equal(report.remaining, 1);
  assert.equal(journal.enqueue(v8.serialize({ payload: "new" }), 1), 3);
  journal.close();
  const files = segmentFiles(dir);
  assert.equal(files.length, 2);
  assert.deepEqual(fs.readFileSync(firstFile), legacy);
  assert.equal(fs.readFileSync(files[1])[7], 2);
  const recovered = new Journal(dir, { fs: fastFs });
  assert.equal(recovered.open().messages, 3);
  assert.equal(recovered.remaining, 1);
  assert.equal(v8.deserialize(recovered.read().payload).payload, "v1 A");
  assert.equal(v8.deserialize(recovered.read().payload).payload, "v1 B");
  assert.deepEqual(v8.deserialize(recovered.read().payload), { payload: "new" });
  recovered.close();
});

test("failed recovery cannot delete the only copy of a release count", (t) => {
  const dir = tempDir(t);
  const first = new Journal(dir, { fs: fastFs });
  first.open();
  first.setRemaining(7);
  first.checkpoint();
  first.close();
  const [original] = segmentFiles(dir);
  const before = fs.readFileSync(original);
  const last = path.join(dir, "000000000002.mqj");
  // A crash left the new segment with just its file header.
  fs.writeFileSync(last, before.subarray(0, 8));

  for (const fail of ["write", "flush"]) {
    const disk = trackedDisk((file) => {
      if (fail === "flush" && file === last) {
        throw ioError();
      }
    });
    if (fail === "write") {
      disk.writevSync = () => {
        throw ioError();
      };
    }
    const broken = new Journal(dir, { fs: disk });
    assert.throws(() => broken.open(), { code: "EIO" });
    assert.equal(broken.isOpen, false);
    assert.deepEqual(fs.readFileSync(original), before);
  }
  const recovered = new Journal(dir, { fs: fastFs });
  assert.equal(recovered.open().remaining, 7);
  recovered.close();
});

for (const stage of ["unlink", "directory"]) {
  test(`an uncertain segment rollback (${stage}) prevents later confirmations on the old segment`,
    { skip: stage === "directory" && process.platform === "win32" }, async (t) => {
      const dir = tempDir(t);
      const next = path.join(dir, "000000000002.mqj");
      let fail = false;
      let removed = false;
      const disk = trackedDisk((file) => {
        if (fail && (file === next || (stage === "directory" && removed && file === dir))) {
          throw ioError();
        }
      });
      // The completed reset reached the OS. Its file fsync and either its
      // removal or the fsync confirming that removal fail independently.
      disk.unlinkSync = (file) => {
        if (fail && file === next && stage === "unlink") {
          throw ioError();
        }
        fs.unlinkSync(file);
        removed = true;
      };
      const journal = new Journal(dir, { fs: disk, syncDelay: 60000 });
      journal.open();
      try {
        journal.enqueue(Buffer.from("A"));
        journal.enqueue(Buffer.from("B"));
        const outcomes = [];
        journal.sync((err) => outcomes.push(err));
        fail = true;
        assert.equal(journal.clear(), false);
        assert.equal(fs.existsSync(next), stage === "unlink");
        const old = segmentFiles(dir)[0];
        const before = fs.readFileSync(old);
        fail = false;
        assert.throws(() => journal.enqueue(Buffer.from("later")), { code: "EIO" });
        journal.sync((err) => outcomes.push(err));
        await Promise.resolve();
        assert.deepEqual(outcomes.map((err) => err.code), ["EIO", "EIO"]);
        assert.equal(journal.checkpoint(), false);
        assert.deepEqual(fs.readFileSync(old), before);
      } finally {
        journal.close();
      }
      const recovered = new Journal(dir, { fs: fastFs });
      assert.equal(recovered.open().messages, stage === "unlink" ? 0 : 2);
      assert.equal(recovered.enqueue(Buffer.from("new request after reopen")), 3);
      recovered.close();
    });
}

test("a failed directory fsync can leave only an inert empty segment", { skip: process.platform === "win32" }, (t) => {
  const dir = tempDir(t);
  const next = path.join(dir, "000000000002.mqj");
  let fail = false;
  const disk = trackedDisk((file) => {
    if (fail && file === dir) {
      throw ioError();
    }
  });
  disk.unlinkSync = (file) => {
    if (fail && file === next) {
      throw ioError();
    }
    fs.unlinkSync(file);
  };
  const journal = new Journal(dir, { fs: disk });
  journal.open();
  journal.enqueue(Buffer.alloc(10));
  fail = true;
  assert.equal(journal.clear(), true, "the reset is written in the old segment");
  assert.equal(fs.statSync(next).size, 0);
  fail = false;
  journal.enqueue(Buffer.from("after reset"));
  journal.setRemaining(5);
  journal.checkpoint();
  journal.close();
  const recovered = new Journal(dir, { fs: fastFs });
  assert.equal(recovered.open().remaining, 5);
  assert.equal(recovered.read().payload.toString(), "after reset");
  recovered.close();
});
