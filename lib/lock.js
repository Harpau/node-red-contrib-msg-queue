"use strict";

/*
 * Keeps two Node-RED processes from writing to the same queue directory.
 *
 * A file that just names a process ID is not enough: after a crash or a
 * power failure the ID can belong to another program, in a container it is
 * usually the same one again, and the queue would stay locked. What counts
 * is therefore only what the operating system itself can confirm:
 *
 * - macOS, BSD and Windows open the lock file exclusively. The system gives
 *   it free when the process ends, no matter how.
 * - Linux has no such flag. The file names the process ID together with the
 *   start of the machine and of the process, which /proc shows for every
 *   running process, and the inode, so that a copy of a queue is not locked.
 *
 * Where neither works, for example on some network drives, the queue runs
 * without a lock. Processes in different containers or on different machines
 * do not see each other on Linux.
 */

const nodeFs = require("node:fs");
const path = require("node:path");

const LOCK_FILE = "lock";
const FILE_MODE = 0o600;
// O_EXLOCK of open(2), and the flag with which libuv shares a file with nobody.
const EXCLUSIVE = { darwin: 0x20, freebsd: 0x20, openbsd: 0x20, win32: 0x10000000 }[process.platform];

// Linux: the lock files this process holds. Its own ID proves nothing.
const held = new Set();

function inUse(file, pid) {
  const owner = pid === undefined ? "another process" : `the process ${pid}`;
  return Object.assign(new Error(`${file} is locked by ${owner}`), { code: "ERR_MSG_QUEUE_IN_USE", pid });
}

function readOwner(fsImpl, file) {
  try {
    const owner = JSON.parse(fsImpl.readFileSync(file, "utf8"));
    return owner !== null && Number.isSafeInteger(owner.pid) ? owner : null;
  } catch (_) {
    // Empty or torn after a power failure, or already gone.
    return null;
  }
}

/** Identifies a running process beyond its ID; null when there is none. */
function processStart(pid) {
  try {
    const boot = nodeFs.readFileSync("/proc/sys/kernel/random/boot_id", "latin1").trim();
    const stat = nodeFs.readFileSync(`/proc/${pid}/stat`, "latin1");
    // The name of the program, in parentheses, can contain anything.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ended = fields[0] === "Z" || fields[0] === "X";
    return ended ? null : `${boot}/${fields[19]}`;
  } catch (_) {
    return null;
  }
}

function lockExclusively(fsImpl, file) {
  const { O_RDWR, O_CREAT, O_NONBLOCK = 0 } = nodeFs.constants;
  let fd;
  try {
    fd = fsImpl.openSync(file, O_RDWR | O_CREAT | O_NONBLOCK | EXCLUSIVE, FILE_MODE);
  } catch (err) {
    if (err.code === "EAGAIN") {
      throw inUse(file, readOwner(fsImpl, file)?.pid);
    }
    if (err.code === "EBUSY") {
      // Windows also refuses while a virus scanner reads the file, which
      // lets others read it as well. The owner of a queue does not.
      try {
        fsImpl.closeSync(fsImpl.openSync(file, "r"));
      } catch (again) {
        if (again.code === "EBUSY") {
          throw inUse(file);
        }
      }
    }
    throw err;
  }
  try {
    // Only for the message that another process shows.
    fsImpl.ftruncateSync(fd, 0);
    fsImpl.writeSync(fd, JSON.stringify({ pid: process.pid }));
  } catch (_) {
    // The lock itself does not depend on it.
  }
  return () => {
    const remove = () => {
      try {
        fsImpl.unlinkSync(file);
        return true;
      } catch (_) {
        return false;
      }
    };
    // Removed while it is still locked, so that nobody else can hold the
    // file that disappears. Windows only allows it afterwards.
    const removed = remove();
    fsImpl.closeSync(fd);
    if (!removed) {
      remove();
    }
  };
}

function lockByProcess(fsImpl, file) {
  const started = processStart(process.pid);
  if (started === null) {
    return () => {};
  }
  const inode = (stat) => String(stat.ino);
  const owner = readOwner(fsImpl, file);
  if (owner !== null && owner.started === processStart(owner.pid) && owner.inode === inode(fsImpl.statSync(file, { bigint: true }))) {
    if (owner.pid !== process.pid || held.has(file)) {
      throw inUse(file, owner.pid);
    }
  }
  fsImpl.rmSync(file, { force: true });
  const fd = fsImpl.openSync(file, "wx", FILE_MODE);
  try {
    fsImpl.writeSync(fd, JSON.stringify({ pid: process.pid, started, inode: inode(fsImpl.fstatSync(fd, { bigint: true })) }));
  } finally {
    fsImpl.closeSync(fd);
  }
  held.add(file);
  return () => {
    held.delete(file);
    try {
      fsImpl.unlinkSync(file);
    } catch (_) {
      // Without this process it does not lock anything.
    }
  };
}

/**
 * Locks a queue directory for this process and returns the function that
 * unlocks it. Throws ERR_MSG_QUEUE_IN_USE, with the process ID as `pid` if
 * it is known, when the directory is certainly in use.
 */
function lockDirectory(fsImpl, dir) {
  const file = path.join(path.resolve(dir), LOCK_FILE);
  try {
    return EXCLUSIVE === undefined ? lockByProcess(fsImpl, file) : lockExclusively(fsImpl, file);
  } catch (err) {
    if (err.code === "ERR_MSG_QUEUE_IN_USE") {
      throw err;
    }
    // A missing lock is no reason to refuse messages.
    return () => {};
  }
}

module.exports = { lockDirectory };
