"use strict";

// Shared helpers for the test files. This file contains no tests itself.

const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const registerMsgQueueNode = require("../nodes/msg-queue");
const registerMsgQueueControlNode = require("../nodes/msg-queue-control");

/**
 * Creates a temporary directory that is removed when the test ends.
 */
function tempDir(t, prefix = "msg-queue-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * The real file system without waiting for the disk. On macOS every fsync
 * is a full flush of the drive and takes about 20 ms, which adds up to
 * minutes in tests that restart a queue hundreds of times. What a test
 * checks does not depend on the flush: crashes are simulated by copying or
 * cutting the files.
 */
const fastFs = {
  ...fs,
  fsyncSync() {},
  fsync(fd, callback) {
    setImmediate(callback, null);
  },
};

function tick() {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function ticks(count) {
  for (let i = 0; i < count; i += 1) {
    await tick();
  }
}

/**
 * Waits until a node has stopped sending: a release hands over one message
 * per event loop turn.
 */
async function quiet(node, idleTurns = 5) {
  let seen = node.sent.length;
  let idle = 0;
  for (let turn = 0; turn < 100000 && idle < idleTurns; turn += 1) {
    await tick();
    if (node.sent.length === seen) {
      idle += 1;
    } else {
      seen = node.sent.length;
      idle = 0;
    }
  }
}

function segmentFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".mqj"))
    .sort()
    .map((name) => path.join(dir, name));
}

/**
 * A stand-in for the Node-RED runtime API, as far as the nodes use it.
 * `RED._` returns the message key and its values, so tests can assert on
 * both without depending on the wording of a translation. Queues skip the
 * disk flush (see fastFs) and the wait before it unless a test passes its
 * own journalOptions.
 */
function createRuntime({ userDir, settings = {}, overrides = {} } = {}) {
  const types = new Map();
  const instances = new Map();
  const configured = new Map();
  const events = new EventEmitter();

  const RED = {
    settings: { userDir, ...settings },
    events,
    _(key, values) {
      return values === undefined ? key : `${key} ${JSON.stringify(values)}`;
    },
    nodes: {
      createNode(node, config) {
        node.id = config.id;
        node.type = config.type;
        node.z = config.z;
        node.handlers = new Map();
        node.on = (event, handler) => {
          node.handlers.set(event, handler);
        };
        node.sent = [];
        node.send = (msg) => {
          node.sent.push(msg);
        };
        node.statuses = [];
        node.status = (status) => {
          node.statuses.push(status);
        };
        node.warnings = [];
        node.warn = (text) => {
          node.warnings.push(text);
        };
        node.errors = [];
        node.error = (text) => {
          node.errors.push(text);
        };
        node.logs = [];
        node.log = (text) => {
          node.logs.push(text);
        };
      },
      registerType(type, constructor) {
        types.set(type, constructor);
      },
      getNode(id) {
        return instances.get(id) || null;
      },
      eachNode(callback) {
        for (const config of configured.values()) {
          callback(config);
        }
      },
    },
  };

  registerMsgQueueNode(RED, { statusInterval: 0, journalOptions: { fs: fastFs, syncDelay: 0 }, ...overrides });
  registerMsgQueueControlNode(RED);

  const runtime = {
    RED,
    types,
    events,
    /** Creates and starts a node, as a deploy does. */
    start(config) {
      const Constructor = types.get(config.type);
      const node = new Constructor(config);
      instances.set(config.id, node);
      configured.set(config.id, config);
      return node;
    },
    queue(id = "queue-1", config = {}) {
      return runtime.start({ id, type: "msg-queue", z: "flow-1", name: "", ...config });
    },
    control(queueId = "queue-1", id = "control-1", config = {}) {
      return runtime.start({ id, type: "msg-queue control", z: "flow-1", name: "", queue: queueId, ...config });
    },
    /**
     * Delivers a message to a node. Resolves once the node reports the
     * message as handled, with the messages it sent and the reported error.
     */
    receive(node, msg) {
      return new Promise((resolve) => {
        const sent = [];
        node.handlers.get("input")(
          msg,
          (out) => {
            sent.push(out);
            node.sent.push(out);
          },
          (error) => {
            resolve({ sent, error: error || null });
          }
        );
      });
    },
    /**
     * Stops a node. `removed` is what Node-RED passes for a deleted or
     * disabled node; `deleted` also takes it out of the flow configuration.
     */
    stop(node, { removed = false, deleted = false } = {}) {
      instances.delete(node.id);
      if (deleted) {
        configured.delete(node.id);
      }
      return new Promise((resolve) => {
        const handler = node.handlers.get("close");
        if (!handler) {
          resolve();
        } else if (handler.length >= 2) {
          handler(removed, resolve);
        } else {
          handler();
          resolve();
        }
      });
    },
    flowsStarted() {
      events.emit("flows:started", {});
    },
  };
  return runtime;
}

function lastStatus(node) {
  return node.statuses[node.statuses.length - 1];
}

function payloads(messages) {
  return messages.map((msg) => msg.payload);
}

module.exports = { tempDir, tick, ticks, quiet, fastFs, segmentFiles, createRuntime, lastStatus, payloads };
