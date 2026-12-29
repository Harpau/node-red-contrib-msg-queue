"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { Journal } = require("../lib/journal");
const codec = require("../lib/codec");
const { flowsStarted } = require("../lib/flows-started");
const { queueDirectory, existingQueueDirectory } = require("../lib/queue-directory");

// One release from the stored backlog per event loop turn gives downstream
// nodes a chance to receive it and lets a new count interrupt a long release.
const DRAIN_BATCH = 1;
const STATUS_INTERVAL_MS = 250;
const STORAGE_ERROR_INTERVAL_MS = 10000;
const MAX_REMEMBERED_WARNINGS = 50;
// Time between two attempts to open a queue that another process still uses.
const REOPEN_INTERVAL_MS = 5000;

module.exports = function registerMsgQueueNode(RED, overrides = {}) {
  const journalOptions = overrides.journalOptions || {};
  const drainBatch = overrides.drainBatch || DRAIN_BATCH;
  const statusInterval = overrides.statusInterval === undefined ? STATUS_INTERVAL_MS : overrides.statusInterval;
  const starting = flowsStarted(RED);
  // What a stopped queue leaves to the node that a deploy starts in its
  // place, by directory. A restart of Node-RED reads the files instead.
  const handovers = new Map();

  function MsgQueueNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.name = config.name;
    const directory = queueDirectory(RED.settings || {}, node.id);
    node.directory = directory;
    const members = configurationMembers(RED, config);

    let journal = null;
    let openError = null;
    let closed = false;
    let drainHandle = null;
    let reopenTimer = null;
    let flowsRunning = false;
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
      // A status node hands the numbers on, so that a flow can use them
      // without taking the text apart.
      const values = { queued: journal.length, remaining: journal.remaining };
      if (storageError !== null) {
        return { fill: "red", shape: "dot", text: RED._("msg-queue.status.storage-error", values), ...values };
      }
      if (values.remaining > 0) {
        return values.queued > 0
          ? { fill: "green", shape: "dot", text: RED._("msg-queue.status.releasing", values), ...values }
          : { fill: "green", shape: "ring", text: RED._("msg-queue.status.passing", values), ...values };
      }
      return {
        fill: values.queued > 0 ? "blue" : "grey",
        shape: values.queued > 0 ? "dot" : "ring",
        text: RED._("msg-queue.status.holding", values),
        ...values,
      };
    }

    function emitStatus() {
      const status = currentStatus();
      const key = JSON.stringify(status);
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

    function changeState(change) {
      const before = journal.writes;
      const previousError = journal.lastError;
      try {
        journal.changeState(change);
      } catch (err) {
        throw storageFailure(err);
      }
      if (journal.writes !== before && journal.lastError === previousError) {
        storageError = null;
      }
    }

    function quarantine(record, err) {
      const file = path.join(node.directory, `undecodable-${record.seq}.bin`);
      let saved = true;
      try {
        fs.writeFileSync(file, record.payload, { mode: 0o600 });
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
      if (closed || journal === null || journal.remaining === 0 || journal.length === 0) {
        return;
      }
      const released = [];
      try {
        changeState(() => {
          while (released.length < drainBatch && journal.remaining > released.length && journal.length > 0) {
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
          journal.setRemaining(journal.remaining - released.length);
        });
      } catch (_) {
        // The failure is reported. A new input or control can retry.
        return;
      }
      // The removal is written to the journal before the messages are sent:
      // a message that left the node is never sent again after a restart of
      // Node-RED.
      for (const msg of released) {
        node.send(msg);
      }
      updateStatus();
      if (journal.remaining > 0 && journal.length > 0) {
        scheduleDrain();
      }
    }

    function unavailable() {
      if (closed) {
        return new Error(RED._("msg-queue.errors.stopping"));
      }
      return new Error(openFailure());
    }

    function openFailure() {
      return openError.code === "ERR_MSG_QUEUE_IN_USE"
        ? RED._("msg-queue.errors.in-use", { directory: node.directory, pid: openError.pid || "?" })
        : RED._("msg-queue.errors.unavailable", { error: openError.message, directory: node.directory });
    }

    function storageFailure(err) {
      return new Error(RED._("msg-queue.errors.storage", { error: err.message, directory: node.directory }));
    }

    function whenStored(done) {
      if (typeof done !== "function") {
        return;
      }
      journal.sync((err) => {
        if (err) {
          done(storageFailure(err));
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
      changeState(() => journal.setRemaining(count));
      whenStored(done);
      if (count > 0 && journal.length > 0) {
        scheduleDrain();
      }
      updateStatus();
    };

    /**
     * Adds to the number of messages that are still to be released. Used by
     * the msg-queue control node.
     */
    node.addReleaseCount = function addReleaseCount(count, done) {
      if (journal === null || closed) {
        throw unavailable();
      }
      // A queue that is kept open with the largest number stays open.
      node.setReleaseCount(Math.min(journal.remaining + count, Number.MAX_SAFE_INTEGER), done);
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
      if (!journal.clear()) {
        throw storageFailure(journal.lastError);
      }
      storageError = null;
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

    function onJournalWarning(info) {
      if (info.code === "undeletable") {
        node.warn(RED._("msg-queue.warn.undeletable", info));
      } else if (info.code === "directory-sync") {
        warnOnce("directory-sync", RED._("msg-queue.warn.directory-sync", { directory: node.directory, error: info.error }));
      } else if (info.code === "reserve") {
        warnOnce("reserve", RED._("msg-queue.warn.reserve", { directory: node.directory }));
      } else {
        node.error(RED._("msg-queue.errors.damaged", { directory: node.directory }));
      }
    }

    function openJournal() {
      reopenTimer = null;
      const waiting = openError !== null;
      try {
        node.directory = existingQueueDirectory(journalOptions.fs || fs, directory, node.id, (legacy) =>
          new Error(RED._("msg-queue.errors.ambiguous-directory", { legacy, directory }))
        );
        const handover = handovers.get(node.directory);
        handovers.delete(node.directory);
        const opened = new Journal(node.directory, {
          ...journalOptions,
          handover,
          owner: { id: node.id, name: node.name, flow: node.z },
          onWarn: onJournalWarning,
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
          node.log(RED._("msg-queue.log.restored", { queued: report.messages, remaining: report.remaining, directory: node.directory }));
        } else {
          node.log(RED._("msg-queue.log.opened", { directory: node.directory }));
        }
      } catch (err) {
        openError = err;
        const inUse = err.code === "ERR_MSG_QUEUE_IN_USE";
        if (!waiting || !inUse) {
          node.error(openFailure());
        }
        if (inUse) {
          // The other process may be one that is just being replaced.
          reopenTimer = setTimeout(openJournal, REOPEN_INTERVAL_MS);
          if (typeof reopenTimer.unref === "function") {
            reopenTimer.unref();
          }
        }
        return;
      }
      if (waiting) {
        updateStatus();
        if (flowsRunning) {
          resumeRelease();
        }
      }
    }

    function resumeRelease() {
      if (journal !== null && journal.remaining > 0 && journal.length > 0) {
        scheduleDrain();
      }
    }

    function onFlowsStarted() {
      starting.remove(onFlowsStarted);
      flowsRunning = true;
      // Node-RED only hands a status to status nodes once the flows are
      // running, so the one published above did not reach them.
      lastStatus = "";
      updateStatus();
      // A release that was interrupted by the restart continues now that
      // the nodes behind this one are running.
      resumeRelease();
    }

    openJournal();
    updateStatus();
    if (!starting.add(onFlowsStarted)) {
      flowsRunning = true;
      resumeRelease();
    }

    node.on("input", (msg, send, done) => {
      if (journal === null || closed) {
        done(unavailable());
        return;
      }
      if (journal.remaining > 0 && journal.length === 0) {
        // Nothing is waiting and messages are still due: hand it straight on.
        try {
          changeState(() => journal.setRemaining(journal.remaining - 1));
        } catch (err) {
          done(err);
          return;
        }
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
      // Stored again: the next time the disk is full is worth a new warning.
      warned.delete("reserve");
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
      starting.remove(onFlowsStarted);
      if (reopenTimer !== null) {
        clearTimeout(reopenTimer);
        reopenTimer = null;
      }
      if (journal === null) {
        done();
        return;
      }
      const closing = journal;
      const queued = closing.length;
      closing.close(() => {
        // Node-RED also reports disabled nodes as removed, and omits the
        // flag altogether when closing the contents of a subflow instance.
        if ((removed || config._alias) && members.length > 0 && configuredMembers(RED, members)?.length < members.length) {
          if (queued === 0) {
            closing.destroy();
          } else {
            node.warn(RED._("msg-queue.warn.orphaned", { queued, directory: node.directory }));
          }
        } else if (closing.handover !== null) {
          handovers.set(node.directory, closing.handover);
        }
        done();
      });
    });
  }

  RED.nodes.registerType("msg-queue", MsgQueueNode);
};

// A subflow queue is identified by its template node and its whole chain
// of instances. Keep the members present in the original configuration:
// packaged subflows can have private template nodes that eachNode omits.
function configurationMembers(RED, config) {
  if (!config._alias) {
    return [{ id: config.id, type: config.type }];
  }
  const chain = [];
  let member = config;
  for (let flow = config._flow; flow && flow.subflowInstance; flow = flow.parent) {
    chain.push({ id: member._alias || member.id, type: member.type, z: flow.subflowDef.id });
    member = flow.subflowInstance;
  }
  chain.push({ id: member._alias || member.id, type: member.type });
  return configuredMembers(RED, chain) || [];
}

function configuredMembers(RED, members) {
  const found = [];
  try {
    RED.nodes.eachNode((candidate) => {
      const match = members.find(
        (member) => member.id === candidate.id && member.type === candidate.type && (member.z === undefined || member.z === candidate.z)
      );
      if (match) {
        found.push(match);
      }
    });
  } catch (_) {
    // If the runtime cannot confirm removal, preserve the queue.
    return null;
  }
  return found;
}

module.exports.queueDirectory = queueDirectory;
