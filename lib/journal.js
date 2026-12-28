"use strict";

/*
 * Durable FIFO journal for one queue.
 *
 * On disk a queue is a directory of numbered segment files. A segment starts
 * with an 8 byte file header and is followed by records:
 *
 *   offset  size  field
 *        0     4  record magic (ab 4d 51 0a)
 *        4     1  type (1 = message, 2 = state)
 *        5     1  codec of a message payload (0 for state records)
 *        6     1  flags (1 = the payload is masked)
 *        7     1  reserved, zero
 *        8     8  sequence number, little endian
 *       16     4  payload length, little endian
 *       20     4  CRC-32 over bytes 4..19 and the payload, little endian
 *       24     n  payload
 *
 * Message records carry a strictly increasing sequence number. State records
 * carry the queue state as JSON: `head` (sequence number of the next message
 * to deliver), `next` (next sequence number to assign) and `remaining` (the
 * release counter). The most recent state record wins. Every segment begins
 * with a state record, so the newest segment always holds a current state and
 * older segments can be deleted once everything in them has been delivered.
 *
 * After damage the reader searches for the next record magic. Whoever can
 * send messages could therefore put complete records into them, and one
 * damaged byte would turn these into messages or into a new state. For this
 * reason a message that would bring the magic into the file is masked: four
 * random bytes come first, and every byte that follows is combined with one
 * of them by exclusive or. State records are never masked. Only a segment
 * that holds a masked payload has version 3 in its file header.
 *
 * Records are only ever appended. A record is handed to the operating
 * system with one positional write, which is enough to survive a crash of
 * the Node-RED process. It reaches the disk with the next fsync; fsyncs run
 * asynchronously, a short time after the first unflushed write, and cover
 * all records written before they started (group commit). A torn record at
 * the end of the newest segment fails its CRC and is cut off on the next
 * start.
 *
 * More files lie next to the segments. None of them is needed to read the
 * queue:
 *
 *   lock        keeps a second process out while the queue is open (lock.js)
 *   queue.json  names the node the queue belongs to, for people
 *   reserve-1   occupy space for state records, so that messages can still be
 *   reserve-2   released and discarded when the disk is full
 *
 * When there is no space for a state record, a file of the reserve is
 * overwritten in place with a file header, the state and zeros, and renamed
 * to become the next segment. It never holds messages. When it is used up,
 * the other file follows, and the first one goes back to the reserve: what a
 * queue occupies is never free for others to take. Such a segment ends with
 * zeros instead of the end of the file.
 */

const crypto = require("node:crypto");
const nodeFs = require("node:fs");
const path = require("node:path");
const { crc32 } = require("./crc32");
const { lockDirectory } = require("./lock");

const FILE_MAGIC = Buffer.from("NRMQJNL", "latin1");
// Version 2 also supports messages carrying additional Error properties,
// version 3 masked payloads. The record layout is otherwise the same in all
// versions. A segment gets the lowest version that describes its content:
// this way an earlier release of the package can take over a queue again.
const FORMAT_VERSION = 3;
const UNMASKED_VERSION = 2;
const FILE_HEADER_BYTES = FILE_MAGIC.length + 1;

const RECORD_MAGIC = Buffer.from([0xab, 0x4d, 0x51, 0x0a]);
const RECORD_HEADER_BYTES = 24;
const TYPE_MESSAGE = 1;
const TYPE_STATE = 2;
const FLAG_MASKED = 1;
const MASK_BYTES = 4;

const DEFAULT_SEGMENT_BYTES = 8 * 1024 * 1024;
const DEFAULT_COMPACT_BYTES = 1024 * 1024;
// Time between a write and the fsync that makes it durable. Everything
// written in that window shares one fsync. This bounds what a power failure
// can take (a process crash loses nothing: the data is with the operating
// system as soon as it is written) and keeps the number of disk flushes low,
// which matters on SD cards. On macOS and Windows a write that grows a file
// also has to wait for a flush that is running on it, so flushing back to
// back would stall Node-RED.
const DEFAULT_SYNC_DELAY_MS = 100;
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_PAYLOAD_BYTES = 0xffffffff - MASK_BYTES;
const TWO_POW_32 = 0x100000000;
const SEGMENT_FILE = /^(\d{12})\.mqj$/;
const OWNER_FILE = "queue.json";
const RESERVE_FILES = ["reserve-1", "reserve-2"];
const RESERVE_BYTES = 32 * 1024;
const EMPTY = Buffer.alloc(0);
// Stored messages can contain confidential data: only the account that runs
// Node-RED gets access. This applies to what the journal creates; the modes
// of existing directories and files are left to the administrator.
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

// Answers of file systems on which a directory cannot be opened or flushed,
// for example some network drives and shared folders of virtual machines. The
// queue works there as on Windows. Any other error, such as EIO, counts.
const NO_DIRECTORY_OPEN = new Set(["EISDIR", "EACCES", "EPERM"]);
const NO_DIRECTORY_FSYNC = new Set(["EINVAL", "EBADF", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

function noop() {}

function isDiskFull(err) {
  return err.code === "ENOSPC" || err.code === "EDQUOT";
}

function closeQuietly(fsImpl, fd) {
  try {
    fsImpl.closeSync(fd);
  } catch (_) {
    // Nothing useful can be done about a failing close.
  }
}

/** Returns the error of a file system that cannot flush a directory. */
function syncDirectory(fsImpl, dir) {
  // Node's file API does not provide directory handles for fsync on Windows.
  if (process.platform === "win32") {
    return null;
  }
  let fd;
  try {
    fd = fsImpl.openSync(dir, "r");
    fsImpl.fsyncSync(fd);
    return null;
  } catch (err) {
    if ((fd === undefined ? NO_DIRECTORY_OPEN : NO_DIRECTORY_FSYNC).has(err.code)) {
      return err;
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      closeQuietly(fsImpl, fd);
    }
  }
}

/** Identifies a file and its content, as far as the file system tells. */
function fingerprint(fsImpl, segment) {
  const { ino, size, mtimeNs, ctimeNs } = fsImpl.statSync(segment.file, { bigint: true });
  return size === BigInt(segment.size) ? `${ino} ${size} ${mtimeNs} ${ctimeNs}` : null;
}

function writeFully(fsImpl, fd, buffers, position) {
  const pending = buffers.filter((buffer) => buffer.length > 0);
  let offset = position;
  while (pending.length > 0) {
    let written = fsImpl.writevSync(fd, pending, offset);
    if (!(written > 0)) {
      throw Object.assign(new Error("short write to queue journal"), { code: "EIO" });
    }
    offset += written;
    while (pending.length > 0 && written >= pending[0].length) {
      written -= pending[0].length;
      pending.shift();
    }
    if (written > 0) {
      pending[0] = pending[0].subarray(written);
    }
  }
}

function encodeHeader(type, codec, flags, seq, payload) {
  const header = Buffer.alloc(RECORD_HEADER_BYTES);
  RECORD_MAGIC.copy(header, 0);
  header[4] = type;
  header[5] = codec;
  header[6] = flags;
  header.writeUInt32LE(seq % TWO_POW_32, 8);
  header.writeUInt32LE(Math.floor(seq / TWO_POW_32), 12);
  header.writeUInt32LE(payload.length, 16);
  header.writeUInt32LE(crc32(payload, crc32(header.subarray(4, 20))), 20);
  return header;
}

/**
 * Whether the record magic stands in a payload, or begins in the given end
 * of the header in front of it.
 */
function hidesMagic(headerEnd, payload) {
  if (payload.indexOf(RECORD_MAGIC) >= 0) {
    return true;
  }
  const seam = Buffer.concat([headerEnd, payload.subarray(0, RECORD_MAGIC.length - 1)]);
  return seam.indexOf(RECORD_MAGIC) >= 0;
}

function mask(payload) {
  const key = crypto.randomBytes(MASK_BYTES);
  const masked = Buffer.allocUnsafe(MASK_BYTES + payload.length);
  key.copy(masked);
  for (let i = 0; i < payload.length; i += 1) {
    masked[MASK_BYTES + i] = payload[i] ^ key[i % MASK_BYTES];
  }
  return masked;
}

function unmask(masked) {
  const payload = Buffer.allocUnsafe(masked.length - MASK_BYTES);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = masked[MASK_BYTES + i] ^ masked[i % MASK_BYTES];
  }
  return payload;
}

/**
 * Encodes a message so that a sender cannot place the record magic in it.
 * The sender also chooses the length and, by trying, the checksum: the last
 * eight bytes of the header.
 */
function encodeMessage(codec, seq, payload) {
  const header = encodeHeader(TYPE_MESSAGE, codec, 0, seq, payload);
  if (!hidesMagic(header.subarray(16), payload)) {
    return { type: TYPE_MESSAGE, masked: false, header, payload };
  }
  for (;;) {
    // A payload of n bytes rules out about n of the 2^32 masks. The mask is
    // random, so that a sender cannot prepare a payload for it.
    const masked = mask(payload);
    const maskedHeader = encodeHeader(TYPE_MESSAGE, codec, FLAG_MASKED, seq, masked);
    // The length is the same with every mask, so it must not count here. If
    // it equals the magic, the bytes behind it are random.
    if (!hidesMagic(maskedHeader.subarray(17), masked)) {
      return { type: TYPE_MESSAGE, masked: true, header: maskedHeader, payload: masked };
    }
  }
}

/**
 * Read-only sliding window over a file. Views returned by `view` are only
 * valid until the next call.
 */
class FileWindow {
  constructor(fsImpl, fd) {
    this.fs = fsImpl;
    this.fd = fd;
    this.buffer = EMPTY;
    this.start = 0;
    this.end = 0;
  }

  view(offset, length, limit) {
    if (offset < 0 || offset + length > limit) {
      return null;
    }
    if (offset < this.start || offset + length > this.end) {
      const want = Math.min(Math.max(length, READ_CHUNK_BYTES), limit - offset);
      if (this.buffer.length < want || this.buffer.length > 4 * Math.max(want, READ_CHUNK_BYTES)) {
        this.buffer = Buffer.allocUnsafe(want);
      }
      let got = 0;
      while (got < want) {
        const count = this.fs.readSync(this.fd, this.buffer, got, want - got, offset + got);
        if (!(count > 0)) {
          break;
        }
        got += count;
      }
      this.start = offset;
      this.end = offset + got;
      if (got < length) {
        return null;
      }
    }
    return this.buffer.subarray(offset - this.start, offset - this.start + length);
  }
}

/**
 * Returns the record at `offset`, or null when there is no complete, intact
 * record there. The payload is a view into the window.
 */
function readRecord(window, offset, limit) {
  const header = window.view(offset, RECORD_HEADER_BYTES, limit);
  if (
    header === null ||
    header[0] !== RECORD_MAGIC[0] ||
    header[1] !== RECORD_MAGIC[1] ||
    header[2] !== RECORD_MAGIC[2] ||
    header[3] !== RECORD_MAGIC[3]
  ) {
    return null;
  }
  const type = header[4];
  if (type !== TYPE_MESSAGE && type !== TYPE_STATE) {
    return null;
  }
  const codec = header[5];
  const masked = (header[6] & FLAG_MASKED) !== 0;
  const seq = header.readUInt32LE(8) + header.readUInt32LE(12) * TWO_POW_32;
  const length = header.readUInt32LE(16);
  const expected = header.readUInt32LE(20);
  // The header view is invalid once the payload has been requested, so its
  // part of the checksum is taken first.
  const headerCrc = crc32(header.subarray(4, 20));
  if (offset + RECORD_HEADER_BYTES + length > limit) {
    return null;
  }
  const payload = length === 0 ? EMPTY : window.view(offset + RECORD_HEADER_BYTES, length, limit);
  if (payload === null || crc32(payload, headerCrc) !== expected || (masked && length < MASK_BYTES)) {
    return null;
  }
  return { type, codec, masked, seq, length, payload };
}

/**
 * Finds the offset of the next intact record at or after `from`, or -1.
 */
function findNextRecord(window, from, limit) {
  let position = from;
  while (position + RECORD_HEADER_BYTES <= limit) {
    const length = Math.min(READ_CHUNK_BYTES, limit - position);
    const chunk = window.view(position, length, limit);
    if (chunk === null) {
      return -1;
    }
    const index = chunk.indexOf(RECORD_MAGIC);
    if (index < 0) {
      // Keep the last bytes: the magic may straddle two chunks.
      position += length - (RECORD_MAGIC.length - 1);
      continue;
    }
    const candidate = position + index;
    if (readRecord(window, candidate, limit) !== null) {
      return candidate;
    }
    position = candidate + 1;
  }
  return -1;
}

/**
 * Walks all intact records of a segment. Returns the offset behind the last
 * intact record.
 */
function scanRecords(fsImpl, fd, limit, onRecord, onSkip) {
  const window = new FileWindow(fsImpl, fd);
  let offset = FILE_HEADER_BYTES;
  let end = offset;
  while (offset < limit) {
    const record = readRecord(window, offset, limit);
    if (record !== null) {
      onRecord(record, offset);
      offset += RECORD_HEADER_BYTES + record.length;
      end = offset;
      continue;
    }
    const next = findNextRecord(window, offset + 1, limit);
    if (next < 0) {
      break;
    }
    onSkip(next - offset);
    offset = next;
  }
  return end;
}

function parseState(payload) {
  try {
    const state = JSON.parse(payload.toString("utf8"));
    if (
      state !== null &&
      typeof state === "object" &&
      Number.isSafeInteger(state.head) &&
      state.head >= 1 &&
      Number.isSafeInteger(state.next) &&
      state.next >= 1 &&
      Number.isSafeInteger(state.remaining) &&
      state.remaining >= 0
    ) {
      return { head: state.head, next: state.next, remaining: state.remaining };
    }
  } catch (_) {
    // Treated like any other unusable state record.
  }
  return null;
}

function makeSegment(id, file) {
  return { id, file, size: FILE_HEADER_BYTES, baseSize: FILE_HEADER_BYTES, minSeq: Infinity, maxSeq: 0, messages: 0, reserved: false, version: UNMASKED_VERSION };
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

class Journal {
  /**
   * @param {string} dir directory that holds this queue
   * @param {object} [options]
   * @param {number} [options.segmentBytes] size at which a new segment is started
   * @param {number} [options.compactBytes] size above which an empty queue starts a new segment
   * @param {number} [options.syncDelay] milliseconds between a write and its fsync; 0 flushes at once
   * @param {object} [options.owner] description of the queue, stored as queue.json
   * @param {object} [options.handover] `handover` of the journal that was closed last on this directory in this process
   * @param {(info: object) => void} [options.onWarn] recoverable anomalies in stored data
   * @param {(error: Error) => void} [options.onError] storage errors
   * @param {object} [options.fs] file system implementation, for tests
   */
  constructor(dir, options = {}) {
    this.dir = dir;
    this.segmentBytes = positiveInteger(options.segmentBytes, DEFAULT_SEGMENT_BYTES);
    this.compactBytes = positiveInteger(options.compactBytes, DEFAULT_COMPACT_BYTES);
    this.syncDelay = Number.isFinite(options.syncDelay) && options.syncDelay >= 0 ? options.syncDelay : DEFAULT_SYNC_DELAY_MS;
    this.lastError = null;
    this._onWarn = typeof options.onWarn === "function" ? options.onWarn : noop;
    this._onError = typeof options.onError === "function" ? options.onError : noop;
    this._fs = options.fs || nodeFs;
    this._owner = options.owner;
    this._predecessor = options.handover || null;
    this._handover = null;
    this._directorySyncWarned = false;
    this._unlock = noop;
    // Whether both files of the reserve are there. New messages have to wait
    // until they are: they would take the space that the next release needs.
    this._reserveComplete = false;

    this._opened = false;
    this._closed = false;
    this._blockedError = null;
    this._segments = [];
    this._appendFd = -1;
    this._reader = { index: 0, offset: FILE_HEADER_BYTES, fd: -1, window: null };

    this._head = 1;
    this._next = 1;
    this._count = 0;
    this._remaining = 0;
    this._stateDirty = false;
    this._journaledHead = 1;

    this._writeGen = 0;
    this._durableGen = 0;
    this._durableHead = 1;
    this._syncing = false;
    this._syncFd = -1;
    this._syncTimer = null;
    this._waiters = [];
    this._retired = [];
    this._onIdle = null;
    this._undeletable = new Set();
  }

  /** Number of messages waiting in the queue. */
  get length() {
    return this._count;
  }

  /** Number of messages that may still be released. */
  get remaining() {
    return this._remaining;
  }

  /** Bytes currently used by the journal files. */
  get bytes() {
    return this._segments.reduce((sum, segment) => sum + segment.size, 0);
  }

  /** Number of records written since the journal was opened. */
  get writes() {
    return this._writeGen;
  }

  /**
   * What a closed journal knows about its files. With it, the next journal in
   * this process does not have to read them again. Null when only the files
   * themselves can tell.
   */
  get handover() {
    return this._handover;
  }

  get isOpen() {
    return this._opened && !this._closed && this._blockedError === null;
  }

  /**
   * Opens the queue directory and restores the state of the last run.
   * Returns a report: messages, remaining, tornBytes (incomplete last write,
   * normal after a crash or power loss) and damagedBytes (unreadable data
   * elsewhere, which means stored messages were lost). Throws
   * ERR_MSG_QUEUE_IN_USE when another process has the queue open.
   */
  open() {
    if (this._blockedError) {
      throw this._blockedError;
    }
    if (this._opened || this._closed) {
      throw new Error("queue journal cannot be opened twice");
    }
    this._ensureDirectory(path.resolve(this.dir));
    this._unlock = lockDirectory(this._fs, this.dir);
    try {
      const report = this._recover();
      this._writeOwner();
      this._restoreReserve();
      return report;
    } catch (err) {
      this._releaseLock();
      throw err;
    }
  }

  _ensureDirectory(dir) {
    const parent = path.dirname(dir);
    if (!this._fs.statSync(dir, { throwIfNoEntry: false })) {
      if (parent !== dir) {
        this._ensureDirectory(parent);
      }
      this._fs.mkdirSync(dir, { recursive: true, mode: DIRECTORY_MODE });
    }
    // The deepest existing directory can be the result of an earlier mkdir
    // interrupted before its parent was flushed. Sync that entry on retry too.
    this._syncDirectory(parent);
  }

  _syncDirectory(dir) {
    const err = syncDirectory(this._fs, dir);
    if (err !== null && !this._directorySyncWarned) {
      this._directorySyncWarned = true;
      this._warn({ code: "directory-sync", dir: this.dir, error: err.message });
    }
  }

  _releaseLock() {
    const unlock = this._unlock;
    this._unlock = noop;
    unlock();
  }

  _recover() {
    const report = { messages: 0, remaining: 0, tornBytes: 0, damagedBytes: 0 };
    const ids = this._listSegmentIds();
    const { segments, count, position } = this._takeOver(ids) || this._readSegments(ids, report);

    if (segments.length === 0) {
      const created = this._createSegment(ids.length > 0 ? ids[ids.length - 1] + 1 : 1);
      this._segments = [created.segment];
      this._appendFd = created.fd;
      this._count = 0;
      this._reader = { index: 0, offset: created.segment.size, fd: -1, window: null };
    } else {
      const last = segments[segments.length - 1];
      const fd = this._fs.openSync(last.file, "r+");
      try {
        if (!last.reserved && this._fs.fstatSync(fd).size > last.size) {
          this._fs.ftruncateSync(fd, last.size);
        }
      } catch (err) {
        closeQuietly(this._fs, fd);
        throw err;
      }
      this._segments = segments;
      this._appendFd = fd;
      this._count = count;
      this._reader =
        position !== null
          ? { index: position.index, offset: position.offset, fd: -1, window: null }
          : { index: segments.length - 1, offset: last.size, fd: -1, window: null };
      try {
        if (last.version === null || last.version < UNMASKED_VERSION) {
          // A v1 reader must see a version boundary before any new codec.
          this._withReserve(() => this._rotate());
        } else {
          this._appendState();
          if (this._appendFd === fd) {
            this._fs.fsyncSync(fd);
          }
        }
      } catch (err) {
        // The previous segments may still hold the only durable copy of
        // the recovered state. Leave them in place for the next open.
        closeQuietly(this._fs, this._appendFd);
        this._appendFd = -1;
        throw err;
      }
    }

    this._opened = true;
    this._journaledHead = this._head;
    this._markDurable(this._writeGen, this._journaledHead);
    this._collectGarbage();

    report.messages = this._count;
    report.remaining = this._remaining;
    return report;
  }

  /** Uses the knowledge of the predecessor if the files are still the same. */
  _takeOver(ids) {
    const known = this._predecessor;
    this._predecessor = null;
    if (known === null || known.dir !== this.dir || known.segments.length !== ids.length) {
      return null;
    }
    try {
      if (!known.segments.every((segment, index) => segment.id === ids[index] && fingerprint(this._fs, segment) === known.fingerprints[index])) {
        return null;
      }
    } catch (_) {
      return null;
    }
    ({ head: this._head, next: this._next, remaining: this._remaining } = known);
    return known;
  }

  _createHandover() {
    if (this._segments.some((segment) => segment.reserved)) {
      // Written in place: its size does not show whether it has changed.
      return null;
    }
    try {
      const fingerprints = this._segments.map((segment) => fingerprint(this._fs, segment));
      if (fingerprints.includes(null)) {
        return null;
      }
      return {
        dir: this.dir,
        segments: this._segments.map((segment) => ({ ...segment })),
        fingerprints,
        head: this._head,
        next: this._next,
        remaining: this._remaining,
        count: this._count,
        position: this._count > 0 ? { index: this._reader.index, offset: this._reader.offset } : null,
      };
    } catch (_) {
      return null;
    }
  }

  /**
   * Reads all segments and sets the state they contain. Returns the segments,
   * the number of stored messages and the position of the first of them.
   */
  _readSegments(ids, report) {
    const segments = [];
    const incomplete = [];
    let state = null;
    ids.forEach((id, index) => {
      const segment = this._recoverSegment(id, index === ids.length - 1, report, (found) => {
        state = found;
      });
      if (segment !== null) {
        segments.push(segment);
      } else {
        incomplete.push(this._file(id));
      }
    });

    // All versions are understood. Only now may recovery change any file.
    for (const file of incomplete) {
      this._fs.unlinkSync(file);
    }
    if (segments.length > 0) {
      // A previous process may have created its last segment and died before
      // syncing the directory. Secure its name before it can supersede an older state.
      this._syncDirectory(this.dir);
    }
    let minSeq = Infinity;
    let maxSeq = 0;
    for (const segment of segments) {
      if (segment.messages > 0) {
        minSeq = Math.min(minSeq, segment.minSeq);
        maxSeq = Math.max(maxSeq, segment.maxSeq);
      }
    }
    // Without any state record everything that is still stored is delivered.
    this._head = state !== null ? state.head : minSeq === Infinity ? 1 : minSeq;
    this._next = Math.max(state !== null ? state.next : 1, maxSeq + 1, this._head);
    this._remaining = state !== null ? state.remaining : 0;

    let count = 0;
    let position = null;
    segments.forEach((segment, index) => {
      if (segment.messages === 0 || segment.maxSeq < this._head) {
        return;
      }
      if (segment.minSeq >= this._head) {
        count += segment.messages;
        if (position === null) {
          position = { index, offset: FILE_HEADER_BYTES };
        }
        return;
      }
      // The head lies inside this segment: find the first undelivered message.
      this._scanSegment(segment, (record, offset) => {
        if (record.type === TYPE_MESSAGE && record.seq >= this._head) {
          count += 1;
          if (position === null) {
            position = { index, offset };
          }
        }
      });
    });
    return { segments, count, position };
  }

  /**
   * Appends a message. Throws when the message could not be written; the
   * queue is unchanged in that case.
   */
  enqueue(payload, codec = 0) {
    this._assertOpen();
    if (!Buffer.isBuffer(payload)) {
      throw new TypeError("payload must be a Buffer");
    }
    if (payload.length > MAX_PAYLOAD_BYTES) {
      throw new RangeError("message is too large for the queue journal");
    }
    const diskFull = this._reserveComplete ? null : this._restoreReserve();
    if (diskFull !== null) {
      throw diskFull;
    }
    const seq = this._next;
    this._append(encodeMessage(codec, seq, payload));
    const segment = this._active();
    segment.messages += 1;
    segment.maxSeq = seq;
    if (seq < segment.minSeq) {
      segment.minSeq = seq;
    }
    this._next = seq + 1;
    this._count += 1;
    this._scheduleSync();
    return seq;
  }

  /**
   * Takes the oldest message out of the queue. The removal only becomes
   * permanent with the next `checkpoint()`. Returns null when the queue is
   * empty.
   */
  read() {
    this._assertOpen();
    for (;;) {
      this._advanceReader();
      const reader = this._reader;
      const segment = this._segments[reader.index];
      if (reader.offset >= segment.size) {
        if (this._count !== 0) {
          this._warn({ code: "count", missing: this._count });
          this._count = 0;
        }
        return null;
      }
      let window;
      try {
        window = this._readerWindow();
      } catch (err) {
        if (err.code !== "ENOENT") {
          throw err;
        }
        this._warn({ code: "missing", file: segment.file });
        reader.offset = segment.size;
        continue;
      }
      const record = readRecord(window, reader.offset, segment.size);
      if (record === null) {
        const next = findNextRecord(window, reader.offset + 1, segment.size);
        const resume = next < 0 ? segment.size : next;
        this._warn({ code: "damaged", file: segment.file, bytes: resume - reader.offset });
        reader.offset = resume;
        continue;
      }
      reader.offset += RECORD_HEADER_BYTES + record.length;
      if (record.type !== TYPE_MESSAGE || record.seq < this._head) {
        continue;
      }
      this._head = record.seq + 1;
      this._count = Math.max(0, this._count - 1);
      this._stateDirty = true;
      // Copied out of the window: deserialised Buffers alias their input.
      return { seq: record.seq, codec: record.codec, payload: record.masked ? unmask(record.payload) : Buffer.from(record.payload) };
    }
  }

  setRemaining(count) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError("release count must be a non-negative safe integer");
    }
    if (count !== this._remaining) {
      this._remaining = count;
      this._stateDirty = true;
    }
  }

  /**
   * Apply a synchronous change to the reader and release count, and record
   * it before returning to the node. If the state write is rejected, the
   * next release must see the same record and credit as before the attempt.
   * The callback may only read records or change the release count.
   */
  changeState(change, startNewSegment = false) {
    this._assertOpen();
    const { index, offset } = this._reader;
    const head = this._head;
    const count = this._count;
    const remaining = this._remaining;
    const dirty = this._stateDirty;
    let rotationError;
    try {
      change();
      if (startNewSegment) {
        try {
          this._withReserve(() => this._rotate());
          return;
        } catch (err) {
          // A reset can still be recorded in the existing segment. Delay
          // notification until observers can see the final queue state.
          this._assertOpen();
          rotationError = err;
        }
      }
      this._writeState();
      if (rotationError) {
        this._fail(rotationError);
      }
    } catch (err) {
      this._moveReader(index, offset);
      this._head = head;
      this._count = count;
      this._remaining = remaining;
      this._stateDirty = dirty;
      this._fail(err);
      throw err;
    }
  }

  /**
   * Writes the current state (delivered messages, release counter) to the
   * journal. Returns false when that failed; the state stays in memory and
   * is written with the next successful checkpoint.
   */
  checkpoint() {
    if (!this.isOpen) {
      return false;
    }
    try {
      this._writeState();
      return true;
    } catch (err) {
      this._fail(err);
      return false;
    }
  }

  _writeState() {
    if (!this._stateDirty) {
      return;
    }
    this._appendState();
    this._stateDirty = false;
    this._journaledHead = this._head;
    const segment = this._active();
    if (this._count === 0 && segment.size >= this.compactBytes && segment.size > segment.baseSize) {
      // Nothing is stored any more: continue in a fresh file and drop the old one.
      try {
        this._withReserve(() => this._rotate());
      } catch (err) {
        this._fail(err);
      }
    }
    this._scheduleSync();
  }

  /**
   * Calls back once everything written so far has reached the disk, or with
   * an error when the fsync failed.
   */
  sync(callback) {
    if (!this.isOpen) {
      callback(this._blockedError || new Error("queue journal is closed"));
      return;
    }
    this._waiters.push({ gen: this._writeGen, callback });
    if (this._durableGen >= this._writeGen) {
      this._settle(this._durableGen, null);
      return;
    }
    this._scheduleSync();
  }

  /**
   * Discards all stored messages and sets the release counter to zero.
   * Returns false when that could not be recorded on disk.
   */
  clear() {
    this._assertOpen();
    try {
      this.changeState(() => {
        this._head = this._next;
        this._count = 0;
        this._remaining = 0;
        this._stateDirty = true;
      }, true);
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * Flushes and closes the journal. `callback` runs when all file handles
   * are released.
   */
  close(callback = noop) {
    if (this._closed) {
      callback();
      return;
    }
    let error = this._blockedError;
    if (this.isOpen) {
      try {
        if (!this.checkpoint() || this._blockedError) {
          throw this._blockedError || this.lastError;
        }
        if (this._count === 0 && this._active().version !== UNMASKED_VERSION) {
          this._leaveMaskedVersion();
        }
        this._fs.fsyncSync(this._appendFd);
        this._durableGen = this._writeGen;
      } catch (err) {
        error = err;
        this._fail(err);
      }
    }
    this._closed = true;
    if (this._syncTimer !== null) {
      clearTimeout(this._syncTimer);
      this._syncTimer = null;
    }
    this._settle(this._writeGen, error);
    this._releaseReader();
    if (this._appendFd >= 0) {
      this._retire(this._appendFd);
      this._appendFd = -1;
    }
    // Before anybody else can open the queue and change its files.
    this._handover = this._opened && !error ? this._createHandover() : null;
    // A flush that is still running writes nothing new.
    this._releaseLock();
    if (this._syncing) {
      this._onIdle = callback;
    } else {
      callback();
    }
  }

  /**
   * Removes the journal files of a closed queue, and the directory when
   * nothing else is in it.
   */
  destroy() {
    if (!this._closed) {
      throw new Error("queue journal must be closed before it is destroyed");
    }
    if (this._blockedError) {
      return;
    }
    let unlock;
    try {
      unlock = lockDirectory(this._fs, this.dir);
    } catch (_) {
      // Another process has opened the queue since. It is not ours any more.
      return;
    }
    for (const file of [...this._segments.map((segment) => segment.file), ...[OWNER_FILE, ...RESERVE_FILES].map((name) => path.join(this.dir, name))]) {
      try {
        this._fs.unlinkSync(file);
      } catch (_) {
        // Already gone, or left for the user to remove.
      }
    }
    this._segments = [];
    unlock();
    try {
      this._fs.rmdirSync(this.dir);
    } catch (_) {
      // Not empty (quarantined messages) or already gone.
    }
  }

  _assertOpen() {
    if (!this.isOpen) {
      throw this._blockedError || new Error("queue journal is not open");
    }
  }

  _file(id) {
    return path.join(this.dir, `${String(id).padStart(12, "0")}.mqj`);
  }

  _active() {
    return this._segments[this._segments.length - 1];
  }

  _encodeState() {
    const payload = Buffer.from(JSON.stringify({ head: this._head, next: this._next, remaining: this._remaining }), "utf8");
    // Never masked: its content comes from the journal alone, and behind a
    // checksum that equals the magic there is no valid record type.
    return { type: TYPE_STATE, masked: false, header: encodeHeader(TYPE_STATE, 0, 0, this._next, payload), payload };
  }

  _listSegmentIds() {
    const ids = [];
    for (const name of this._fs.readdirSync(this.dir)) {
      const match = SEGMENT_FILE.exec(name);
      if (match !== null) {
        ids.push(Number(match[1]));
      }
    }
    return ids.sort((a, b) => a - b);
  }

  _recoverSegment(id, isLast, report, onState) {
    const file = this._file(id);
    const fd = this._fs.openSync(file, "r");
    try {
      const physical = this._fs.fstatSync(fd).size;
      if (physical < FILE_HEADER_BYTES) {
        if (isLast) {
          report.tornBytes += physical;
        } else if (physical > 0) {
          report.damagedBytes += physical;
        } else {
          // An empty middle segment is also damage, with no bytes to count.
          this._warn({ code: "damaged", file, bytes: 0 });
        }
        return null;
      }
      const header = new FileWindow(this._fs, fd).view(0, FILE_HEADER_BYTES, physical);
      const segment = makeSegment(id, file);
      segment.version = null;
      if (header !== null && header.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC)) {
        segment.version = header[FILE_MAGIC.length];
        if (segment.version < 1 || segment.version > FORMAT_VERSION) {
          throw Object.assign(
            new Error(`queue journal ${file} uses format version ${header[FILE_MAGIC.length]}, which this version cannot read`),
            { code: "ERR_MSG_QUEUE_FORMAT" }
          );
        }
      } else {
        report.damagedBytes += FILE_HEADER_BYTES;
      }
      segment.size = scanRecords(
        this._fs,
        fd,
        physical,
        (record) => {
          if (record.type === TYPE_MESSAGE) {
            segment.messages += 1;
            segment.minSeq = Math.min(segment.minSeq, record.seq);
            segment.maxSeq = Math.max(segment.maxSeq, record.seq);
          } else {
            const state = parseState(record.payload);
            if (state !== null) {
              onState(state);
            }
          }
        },
        (bytes) => {
          report.damagedBytes += bytes;
        }
      );
      if (segment.messages === 0 && physical === RESERVE_BYTES && this._endsWithZeros(fd, segment.size)) {
        segment.reserved = true;
      } else if (isLast) {
        report.tornBytes += physical - segment.size;
      } else {
        report.damagedBytes += physical - segment.size;
      }
      return segment;
    } finally {
      closeQuietly(this._fs, fd);
    }
  }

  _endsWithZeros(fd, from) {
    const rest = new FileWindow(this._fs, fd).view(from, RESERVE_BYTES - from, RESERVE_BYTES);
    return rest !== null && rest.every((byte) => byte === 0);
  }

  _scanSegment(segment, onRecord) {
    const fd = this._fs.openSync(segment.file, "r");
    try {
      scanRecords(this._fs, fd, segment.size, onRecord, noop);
    } finally {
      closeQuietly(this._fs, fd);
    }
  }

  /**
   * Creates a segment that begins with the current state. With `spare`, a
   * file of the reserve becomes the segment, which takes no new space.
   */
  _createSegment(id, spare = null, version = UNMASKED_VERSION) {
    const file = this._file(id);
    const fileHeader = Buffer.alloc(FILE_HEADER_BYTES);
    FILE_MAGIC.copy(fileHeader, 0);
    fileHeader[FILE_MAGIC.length] = version;
    const { header: recordHeader, payload } = this._encodeState();
    let fd;
    let startedState = false;
    try {
      if (spare !== null) {
        // Until it is renamed the file means nothing, afterwards it is
        // complete. Everything behind the state is overwritten as well: the
        // file can hold older states from its last use.
        const used = FILE_HEADER_BYTES + RECORD_HEADER_BYTES + payload.length;
        fd = this._fs.openSync(spare, "r+");
        writeFully(this._fs, fd, [fileHeader, recordHeader, payload, Buffer.alloc(RESERVE_BYTES - used)], 0);
        this._fs.fsyncSync(fd);
        this._fs.closeSync(fd);
        fd = undefined;
        this._fs.renameSync(spare, file);
        startedState = true;
        this._syncDirectory(this.dir);
        fd = this._fs.openSync(file, "r+");
      } else {
        fd = this._fs.openSync(file, "w", FILE_MODE);
        // Secure the name while the file is still empty. A restart can ignore
        // an empty file without mistaking it for a committed release or reset.
        this._syncDirectory(this.dir);
        startedState = true;
        writeFully(this._fs, fd, [fileHeader, recordHeader, payload], 0);
        this._fs.fsyncSync(fd);
      }
    } catch (err) {
      if (fd !== undefined) {
        closeQuietly(this._fs, fd);
      }
      if (startedState || (fd !== undefined && spare === null)) {
        try {
          this._fs.unlinkSync(file);
          if (startedState) {
            this._syncDirectory(this.dir);
          }
        } catch (cleanupError) {
          if (startedState) {
            // A higher-numbered segment with a valid state may survive.
            // Further writes to the older segment could be hidden on restart.
            const blocked = new Error(`cannot confirm removal of ${file} after ${err.message}: ${cleanupError.message}; reopen the queue`, {
              cause: err,
            });
            blocked.code = cleanupError.code || err.code;
            this._blockedError = blocked;
            queueMicrotask(() => this._settle(this._writeGen, blocked));
            throw blocked;
          }
        }
      }
      throw err;
    }
    const segment = makeSegment(id, file);
    segment.size = FILE_HEADER_BYTES + RECORD_HEADER_BYTES + payload.length;
    segment.baseSize = segment.size;
    segment.reserved = spare !== null;
    segment.version = version;
    this._stateDirty = false;
    return { fd, segment };
  }

  _appendState() {
    this._withReserve(() => this._append(this._encodeState()));
  }

  _append({ type, masked, header, payload }) {
    const total = RECORD_HEADER_BYTES + payload.length;
    let segment = this._active();
    const full = segment.size > segment.baseSize && segment.size + total > (segment.reserved ? RESERVE_BYTES : this.segmentBytes);
    if (full || (masked && segment.version !== FORMAT_VERSION)) {
      this._rotate(null, masked ? FORMAT_VERSION : UNMASKED_VERSION);
      if (type === TYPE_STATE) {
        // The new segment already starts with this exact state, on disk.
        // A second append could fail after the change was committed.
        return;
      }
      segment = this._active();
    }
    try {
      writeFully(this._fs, this._appendFd, [header, payload], segment.size);
    } catch (err) {
      // A partial record lies beyond the valid size and is overwritten by the
      // next write; cutting it off keeps the file tidy in the meantime.
      if (!segment.reserved) {
        try {
          this._fs.ftruncateSync(this._appendFd, segment.size);
        } catch (_) {
          // Best effort.
        }
      }
      throw err;
    }
    segment.size += total;
    this._writeGen += 1;
  }

  /** Lets an earlier release of the package take over an empty queue. */
  _leaveMaskedVersion() {
    try {
      this._rotate();
    } catch (err) {
      if (this._blockedError) {
        throw err;
      }
      // The state is complete in the present segment as well.
    }
  }

  /**
   * Starts a new segment that begins with the current state. Everything
   * written before is on disk when this returns.
   */
  _rotate(spare = null, version = UNMASKED_VERSION) {
    const previous = this._appendFd;
    this._fs.fsyncSync(previous);
    const created = this._createSegment(this._active().id + 1, spare, version);
    this._retire(previous);
    this._appendFd = created.fd;
    this._segments.push(created.segment);
    this._writeGen += 1;
    this._journaledHead = this._head;
    this._markDurable(this._writeGen, this._head);
    if (this._waiters.length > 0) {
      // The outer enqueue/state change still owns its sequence and reader.
      // A completion can synchronously send another message into the queue.
      queueMicrotask(() => this._settle(this._durableGen, null));
    }
    this._collectGarbage();
  }

  /**
   * Runs a write that records the current state, and has to work on a full
   * disk as well: without space for it, a file of the reserve takes the state.
   */
  _withReserve(write) {
    try {
      write();
    } catch (err) {
      const spare = isDiskFull(err) && !this._blockedError ? this._findReserve(true) : undefined;
      if (spare === undefined) {
        throw err;
      }
      const first = !this._active().reserved;
      this._reserveComplete = false;
      this._rotate(spare);
      if (first) {
        this._warn({ code: "reserve", dir: this.dir });
      }
    }
  }

  /** Path of a file of the reserve that is there, or of one that is not. */
  _findReserve(present) {
    return RESERVE_FILES.map((name) => path.join(this.dir, name)).find((file) => {
      const stat = this._fs.statSync(file, { throwIfNoEntry: false });
      return present ? stat !== undefined && stat.size === RESERVE_BYTES && stat.isFile() : stat === undefined;
    });
  }

  /**
   * Completes the reserve. Returns the error when the disk is too full for
   * it, otherwise null: then new messages can be stored.
   */
  _restoreReserve() {
    for (const name of RESERVE_FILES) {
      const file = path.join(this.dir, name);
      let fd;
      try {
        if (this._fs.statSync(file, { throwIfNoEntry: false })?.size === RESERVE_BYTES) {
          continue;
        }
        fd = this._fs.openSync(file, "w", FILE_MODE);
        // Random, because some file systems store zeros without using space.
        writeFully(this._fs, fd, [crypto.randomBytes(RESERVE_BYTES)], 0);
      } catch (err) {
        try {
          this._fs.unlinkSync(file);
        } catch (_) {
          // Not created.
        }
        if (isDiskFull(err)) {
          return err;
        }
        // Without a reserve the queue works as long as there is space.
      } finally {
        if (fd !== undefined) {
          closeQuietly(this._fs, fd);
        }
      }
    }
    this._reserveComplete = true;
    const segment = this._active();
    if (segment.reserved) {
      // From here on an ordinary segment, which ends with its last record.
      segment.reserved = false;
      try {
        this._fs.ftruncateSync(this._appendFd, segment.size);
      } catch (_) {
        // The zeros are cut off on the next start.
      }
    }
    return null;
  }

  /** Lets people find out which node a directory belongs to. */
  _writeOwner() {
    if (this._owner === undefined) {
      return;
    }
    const file = path.join(this.dir, OWNER_FILE);
    const text = `${JSON.stringify(this._owner, null, 2)}\n`;
    try {
      if (!this._fs.existsSync(file) || this._fs.readFileSync(file, "utf8") !== text) {
        this._fs.writeFileSync(file, text, { mode: FILE_MODE });
      }
    } catch (_) {
      // The queue works without it.
    }
  }

  _retire(fd) {
    if (this._syncing && this._syncFd === fd) {
      // An fsync is still running on this handle; it is closed afterwards.
      this._retired.push(fd);
    } else {
      closeQuietly(this._fs, fd);
    }
  }

  _readerWindow() {
    const reader = this._reader;
    if (reader.fd < 0) {
      reader.fd = this._fs.openSync(this._segments[reader.index].file, "r");
      reader.window = new FileWindow(this._fs, reader.fd);
    }
    return reader.window;
  }

  _releaseReader() {
    const reader = this._reader;
    if (reader.fd >= 0) {
      closeQuietly(this._fs, reader.fd);
    }
    reader.fd = -1;
    reader.window = null;
  }

  _moveReader(index, offset) {
    if (index !== this._reader.index) {
      this._releaseReader();
    }
    this._reader.index = index;
    this._reader.offset = offset;
  }

  _advanceReader() {
    const last = this._segments.length - 1;
    while (this._reader.index < last && this._reader.offset >= this._segments[this._reader.index].size) {
      this._moveReader(this._reader.index + 1, FILE_HEADER_BYTES);
    }
  }

  /**
   * Deletes segments whose messages have all been delivered, once the state
   * record saying so is on disk.
   */
  _collectGarbage() {
    if (this._count === 0) {
      this._moveReader(this._segments.length - 1, this._active().size);
    } else {
      this._advanceReader();
    }
    const before = this._segments.length;
    while (this._segments.length > 1 && this._reader.index > 0) {
      const segment = this._segments[0];
      if (segment.maxSeq >= this._durableHead || !this._deleteSegment(segment)) {
        break;
      }
      this._segments.shift();
      this._reader.index -= 1;
    }
    // Segments behind the reader that hold nothing but states. A newer one
    // begins with a state that is on disk and replaces them.
    for (let index = this._segments.length - 2; index > this._reader.index; index -= 1) {
      if (this._segments[index].messages === 0 && this._deleteSegment(this._segments[index])) {
        this._segments.splice(index, 1);
      }
    }
    if (!this._reserveComplete && this._opened && this._segments.length < before) {
      this._restoreReserve();
    }
  }

  _deleteSegment(segment) {
    try {
      const reserve = segment.reserved ? this._findReserve(false) : undefined;
      if (reserve !== undefined) {
        this._fs.renameSync(segment.file, reserve);
      } else {
        this._fs.unlinkSync(segment.file);
      }
    } catch (err) {
      if (err.code !== "ENOENT") {
        // Typically a handle that is still open on Windows; retried later.
        if (!this._undeletable.has(segment.file)) {
          this._undeletable.add(segment.file);
          this._warn({ code: "undeletable", file: segment.file, error: err.message });
        }
        return false;
      }
    }
    this._undeletable.delete(segment.file);
    return true;
  }

  _scheduleSync() {
    if (this._syncing || this._syncTimer !== null || !this.isOpen) {
      return;
    }
    if (this._durableGen >= this._writeGen && this._waiters.length === 0) {
      return;
    }
    if (this.syncDelay === 0) {
      this._startSync();
      return;
    }
    this._syncTimer = setTimeout(() => {
      this._syncTimer = null;
      this._startSync();
    }, this.syncDelay);
  }

  _startSync() {
    if (this._syncing || !this.isOpen) {
      return;
    }
    const gen = this._writeGen;
    const head = this._journaledHead;
    const fd = this._appendFd;
    this._syncing = true;
    this._syncFd = fd;
    this._fs.fsync(fd, (err) => {
      this._syncing = false;
      this._syncFd = -1;
      for (const retired of this._retired.splice(0)) {
        closeQuietly(this._fs, retired);
      }
      if (this._closed) {
        const onIdle = this._onIdle;
        this._onIdle = null;
        if (onIdle !== null) {
          onIdle();
        }
        return;
      }
      if (this._blockedError) {
        return;
      }
      if (err) {
        this._fail(err);
        this._settle(gen, err);
        // Writes made during this flush have not had an attempt of their
        // own. Give them one; an idle, failing disk does not spin.
        if (this._writeGen > gen) {
          this._scheduleSync();
        }
        return;
      }
      this._markDurable(gen, head);
      this._collectGarbage();
      this._settle(this._durableGen, null);
      this._scheduleSync();
    });
  }

  _markDurable(gen, head) {
    if (gen > this._durableGen) {
      this._durableGen = gen;
    }
    if (head > this._durableHead) {
      this._durableHead = head;
    }
  }

  _settle(gen, error) {
    if (this._waiters.length === 0 || this._waiters[0].gen > gen) {
      return;
    }
    const ready = [];
    const waiting = [];
    for (const waiter of this._waiters) {
      (waiter.gen <= gen ? ready : waiting).push(waiter);
    }
    this._waiters = waiting;
    for (const waiter of ready) {
      this._call(waiter.callback, waiter.gen <= this._durableGen ? null : error);
    }
  }

  _call(callback, error) {
    try {
      callback(error);
    } catch (err) {
      this._onError(err);
    }
  }

  _warn(info) {
    try {
      this._onWarn(info);
    } catch (_) {
      // A failing log callback must not disturb the queue.
    }
  }

  _fail(error) {
    this.lastError = error;
    try {
      this._onError(error);
    } catch (_) {
      // See _warn.
    }
  }
}

module.exports = {
  Journal,
  FILE_HEADER_BYTES,
  RECORD_HEADER_BYTES,
  RECORD_MAGIC,
  FORMAT_VERSION,
};
