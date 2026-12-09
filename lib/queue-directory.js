"use strict";

const { createHash } = require("node:crypto");
const os = require("node:os");
const path = require("node:path");

function queueDirectory(settings, nodeId) {
  const userDir = settings.userDir || process.env.NODE_RED_HOME || path.join(os.homedir(), ".node-red");
  const configured = typeof settings.msgQueueDir === "string" && settings.msgQueueDir.trim() !== "" ? settings.msgQueueDir.trim() : "msg-queue";
  // Use the exact JS code units, including unpaired surrogates. The old
  // naming scheme could never produce '~', even for a hand-written node ID.
  const hash = createHash("sha256").update(String(nodeId), "utf16le").digest("hex");
  return path.join(path.resolve(userDir, configured), "~" + hash);
}

function directoryStat(fs, file) {
  try {
    return fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch (err) {
    // IDs may exceed the filesystem's limit for a legacy filename.
    if (err.code === "ENAMETOOLONG") {
      return undefined;
    }
    throw err;
  }
}

function sameDirectory(fs, pathname, original) {
  const other = directoryStat(fs, pathname);
  return other !== undefined && other.dev === original.dev && other.ino === original.ino;
}

/**
 * Select an existing journal only if the legacy filename identifies its
 * owner. Do not repair, rename or create anything while checking ownership.
 */
function existingQueueDirectory(fs, target, nodeId, onAmbiguous) {
  let name = String(nodeId).replace(/[^A-Za-z0-9._-]/g, "_");
  if (name === "" || name === "." || name === "..") {
    name = "_" + name;
  }
  const legacy = path.join(path.dirname(target), name);
  const old = directoryStat(fs, legacy);
  if (!old || !old.isDirectory() || !fs.readdirSync(legacy).some((file) => /^\d{12}\.mqj$/.test(file))) {
    return target;
  }

  // Check aliases on this directory's actual filesystem (including mounted
  // or per-directory case-insensitive volumes). A second spelling of the
  // same inode could have belonged to a node which is no longer deployed.
  const toggled = name.replace(/[a-z]/i, (letter) => (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()));
  const foldsCase = toggled !== name && sameDirectory(fs, path.join(path.dirname(target), toggled), old);
  if (name.includes("_") || foldsCase || sameDirectory(fs, legacy + ".", old) || directoryStat(fs, target)) {
    throw onAmbiguous(legacy);
  }
  return legacy;
}

module.exports = { queueDirectory, existingQueueDirectory };
