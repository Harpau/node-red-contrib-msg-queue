"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Journal } = require("../lib/journal");
const codec = require("../lib/codec");

// Messages released per event loop turn. One at a time: the queue never
// runs ahead of the flow behind it, so a crash of Node-RED can only take
// the few messages that were travelling through the flow at that moment.
// It also keeps Node-RED responsive during a long release and lets a new
// release count (for example 0) take effect while one is running.
const DRAIN_BATCH = 1;
const STATUS_INTERVAL_MS = 250;
const STORAGE_ERROR_INTERVAL_MS = 10000;
const MAX_REMEMBERED_WARNINGS = 50;

function queueDirectory(settings, nodeId) {
  const userDir = settings.userDir || process.env.NODE_RED_HOME || path.join(os.homedir(), ".node-red");
  const configured = typeof settings.msgQueueDir === "string" && settings.msgQueueDir.trim() !== "" ? settings.msgQueueDir.trim() : "msg-queue";
  let name = String(nodeId).replace(/[^A-Za-z0-9._-]/g, "_");
  if (name === "" || name === "." || name === "..") {
    name = `_${name}`;
  }
  return path.join(path.resolve(userDir, configured), name);
}

module.exports = function registerMsgQueueNode(RED, overrides = {}) {
  const journalOptions = overrides.journalOptions || {};
  const drainBatch = overrides.drainBatch || DRAIN_BATCH;
  const statusInterval = overrides.statusInterval === undefined ? STATUS_INTERVAL_MS : overrides.statusInterval;

  function MsgQueueNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.name = config.name;
    node.directory = queueDirectory(RED.settings || {}, node.id);

    let journal = null;
    let openError = null;
    let closed = false;
    let draining = false;
    let drainHandle = null;
    let startListener = null;
    let statusTimer = null;
    let statusPending = false;
    let lastStatus = "";
    let storageError = null;
    let lastStorageErrorLog = 0;
    const warned = new Set();

    function warnOnce(key, text) {
      if (warned.has(key)) {
        return;
      }
      if (warned.size >= MAX_REMEMBERED_WARNINGS) {
        warned.clear();
      }
      warned.add(key);
      node.warn(text);
    }

    function reportStorageError(err) {
      storageError = err;
      const now = Date.now();
      if (now - lastStorageErrorLog >= STORAGE_ERROR_INTERVAL_MS) {
        lastStorageErrorLog = now;
        node.error(RED._("msg-queue.errors.storage", { error: err.message, directory: node.directory }));
      }
      updateStatus();
    }

    function currentStatus() {
      if (journal === null) {
        return { fill: "red", shape: "ring", text: RED._("msg-queue.status.unavailable") };
      }
      const values = { queued: journal.length, remaining: journal.remaining };
      if (storageError !== null) {
        return { fill: "red", shape: "dot", text: RED._("msg-queue.status.storage-error", values) };
      }
      if (values.remaining > 0) {
        return values.queued > 0
          ? { fill: "green", shape: "dot", text: RED._("msg-queue.status.releasing", values) }
          : { fill: "green", shape: "ring", text: RED._("msg-queue.status.passing", values) };
      }
      return {
        fill: values.queued > 0 ? "blue" : "grey",
        shape: values.queued > 0 ? "dot" : "ring",
        text: RED._("msg-queue.status.holding", values),
      };
    }

    function emitStatus() {
      const status = currentStatus();
      const key = `${status.fill}|${status.shape}|${status.text}`;
      if (key !== lastStatus) {
        lastStatus = key;
        node.status(status);
      }
    }

    // The status changes with every message; it is published at most once
    // per interval, and the final value always gets through.
    function updateStatus() {
      if (closed) {
        return;
      }
      if (statusInterval <= 0) {
        emitStatus();
        return;
      }
      if (statusTimer !== null) {
        statusPending = true;
        return;
      }
      emitStatus();
      statusTimer = setTimeout(() => {
        statusTimer = null;
        if (statusPending) {
          statusPending = false;
          updateStatus();
        }
      }, statusInterval);
      if (typeof statusTimer.unref === "function") {
        statusTimer.unref();
      }
    }

    function checkpoint() {
      const before = journal.writes;
      if (journal.checkpoint() && journal.writes !== before) {
        // Something was written again: a reported storage problem is over.
        storageError = null;
      }
    }

    function quarantine(record, err) {
      const file = path.join(node.directory, `undecodable-${record.seq}.bin`);
      let saved = true;
      try {
        fs.writeFileSync(file, record.payload);
      } catch (_) {
        saved = false;
      }
      node.error(RED._(saved ? "msg-queue.errors.undecodable-saved" : "msg-queue.errors.undecodable", { error: err.message, file }));
    }

    function scheduleDrain() {
      if (drainHandle === null && !closed) {
        drainHandle = setImmediate(() => {
          drainHandle = null;
          drain();
        });
      }
    }

    function drain() {
      if (closed || journal === null || draining) {
        return;
      }
      draining = true;
      const released = [];
      let failed = false;
      try {
        while (released.length < drainBatch && journal.remaining - released.length > 0 && journal.length > 0) {
          const record = journal.read();
          if (record === null) {
            break;
          }
          try {
            released.push(codec.decode(record.payload, record.codec));
          } catch (err) {
            quarantine(record, err);
          }
        }
      } catch (err) {
        failed = true;
        reportStorageError(err);
      }
      // The removal is written to the journal before the messages are sent:
      // a message that left the node is never sent again after a restart of
      // Node-RED.
      journal.setRemaining(journal.remaining - released.length);
      checkpoint();
      draining = false;
      for (const msg of released) {
        node.send(msg);
      }
      updateStatus();
      if (!failed && journal.remaining > 0 && journal.length > 0) {
        scheduleDrain();
      }
    }

    function unavailable() {
      return new Error(RED._("msg-queue.errors.unavailable", { error: openError ? openError.message : "", directory: node.directory }));
    }

    function whenStored(done) {
      if (typeof done !== "function") {
        return;
      }
      journal.sync((err) => {
        if (err) {
          done(new Error(RED._("msg-queue.errors.storage", { error: err.message, directory: node.directory })));
        } else {
          done();
        }
      });
    }

    /**
     * Sets the number of messages to release, replacing any earlier count.
     * Used by the msg-queue control node.
     */
    node.setReleaseCount = function setReleaseCount(count, done) {
      if (journal === null || closed) {
        throw unavailable();
      }
      journal.setRemaining(count);
      checkpoint();
      whenStored(done);
      if (count > 0 && journal.length > 0) {
        drain();
      }
      updateStatus();
    };

    /**
     * Discards all stored messages and stops releasing. Used by the
     * msg-queue control node.
     */
    node.resetQueue = function resetQueue(done) {
      if (journal === null || closed) {
        throw unavailable();
      }
      const discarded = journal.length;
      if (journal.clear()) {
        storageError = null;
      }
      whenStored(done);
      updateStatus();
      return discarded;
    };

    node.getQueueState = function getQueueState() {
      if (journal === null) {
        return null;
      }
      return { queued: journal.length, remaining: journal.remaining, bytes: journal.bytes };
    };

    try {
      const opened = new Journal(node.directory, {
        ...journalOptions,
        onWarn(info) {
          if (info.code === "undeletable") {
            node.warn(RED._("msg-queue.warn.undeletable", info));
          } else {
            node.error(RED._("msg-queue.errors.damaged", { directory: node.directory }));
          }
        },
        onError: reportStorageError,
      });
      const report = opened.open();
      journal = opened;
      if (report.damagedBytes > 0) {
        node.error(RED._("msg-queue.errors.recovered-damaged", { bytes: report.damagedBytes, directory: node.directory }));
      }
      if (report.tornBytes > 0) {
        node.warn(RED._("msg-queue.warn.recovered-torn", { bytes: report.tornBytes }));
      }
      if (report.messages > 0 || report.remaining > 0) {
        node.log(RED._("msg-queue.log.restored", { queued: report.messages, remaining: report.remaining }));
      }
    } catch (err) {
      openError = err;
      node.error(RED._("msg-queue.errors.unavailable", { error: err.message, directory: node.directory }));
    }

    function onFlowsStarted() {
      RED.events.removeListener("flows:started", startListener);
      startListener = null;
      // Node-RED only hands a status to status nodes once the flows are
      // running, so the one published above did not reach them.
      lastStatus = "";
      updateStatus();
      // A release that was interrupted by the restart continues now that
      // the nodes behind this one are running.
      if (journal !== null && journal.remaining > 0 && journal.length > 0) {
        scheduleDrain();
      }
    }

    updateStatus();
    if (RED.events && typeof RED.events.on === "function") {
      startListener = onFlowsStarted;
      RED.events.on("flows:started", startListener);
    } else if (journal !== null && journal.remaining > 0 && journal.length > 0) {
      scheduleDrain();
    }

    node.on("input", (msg, send, done) => {
      if (journal === null) {
        done(unavailable());
        return;
      }
      if (journal.remaining > 0 && journal.length === 0) {
        // Nothing is waiting and messages are still due: hand it straight on.
        journal.setRemaining(journal.remaining - 1);
        checkpoint();
        send(msg);
        done();
        updateStatus();
        return;
      }
      let encoded;
      try {
        encoded = codec.encode(msg);
      } catch (err) {
        done(new Error(RED._("msg-queue.errors.not-storable", { error: err.message })));
        return;
      }
      try {
        journal.enqueue(encoded.buffer, encoded.codec);
      } catch (err) {
        reportStorageError(err);
        done(new Error(RED._("msg-queue.errors.not-stored", { error: err.message, directory: node.directory })));
        return;
      }
      storageError = null;
      if (encoded.dropped.length > 0) {
        const properties = encoded.dropped.join(", ");
        warnOnce(properties, RED._("msg-queue.warn.dropped", { properties }));
      }
      whenStored(done);
      updateStatus();
      if (journal.remaining > 0) {
        scheduleDrain();
      }
    });

    node.on("close", (removed, done) => {
      closed = true;
      if (drainHandle !== null) {
        clearImmediate(drainHandle);
        drainHandle = null;
      }
      if (statusTimer !== null) {
        clearTimeout(statusTimer);
        statusTimer = null;
      }
      if (startListener !== null) {
        RED.events.removeListener("flows:started", startListener);
        startListener = null;
      }
      if (journal === null) {
        done();
        return;
      }
      const closing = journal;
      const queued = closing.length;
      const remaining = closing.remaining;
      closing.close(() => {
        if (removed) {
          if (queued === 0 && remaining === 0) {
            // Nothing of value is left: do not leave an empty directory behind.
            closing.destroy();
          } else if (queued > 0 && !isConfigured(RED, node)) {
            node.warn(RED._("msg-queue.warn.orphaned", { queued, directory: node.directory }));
          }
        }
        done();
      });
    });
  }

  RED.nodes.registerType("msg-queue", MsgQueueNode);
};

/**
 * Tells a deleted node from one that was only disabled: Node-RED reports
 * both as "removed" when it closes a node.
 */
function isConfigured(RED, node) {
  if (!RED.nodes || typeof RED.nodes.eachNode !== "function") {
    return true;
  }
  const id = node._alias || node.id;
  let found = false;
  try {
    RED.nodes.eachNode((candidate) => {
      if (candidate.id === id) {
        found = true;
      }
    });
  } catch (_) {
    return true;
  }
  return found;
}

module.exports.queueDirectory = queueDirectory;
