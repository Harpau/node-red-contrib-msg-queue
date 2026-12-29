"use strict";

const { flowsStarted } = require("../lib/flows-started");

const QUEUE_TYPE = "msg-queue";

/**
 * Reads a release count from a payload. Accepts non-negative whole numbers
 * and strings that consist of digits only (as delivered by MQTT, HTTP or
 * dashboard inputs). Returns null for everything else.
 */
function parseCount(payload) {
  let value = payload;
  if (typeof value === "string") {
    if (value.length === 0 || /\D/.test(value)) {
      return null;
    }
    value = Number(value);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function describe(payload) {
  if (typeof payload === "string") {
    return JSON.stringify(payload.length > 40 ? `${payload.slice(0, 40)}...` : payload);
  }
  if (typeof payload === "number" || typeof payload === "boolean" || payload === null || payload === undefined) {
    return String(payload);
  }
  return Array.isArray(payload) ? "array" : typeof payload;
}

module.exports = function registerMsgQueueControlNode(RED) {
  const starting = flowsStarted(RED);

  function MsgQueueControlNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.name = config.name;
    node.queue = config.queue;
    // Flows of earlier versions do not have the setting: the message decides.
    const fixed = config.countType === "num";
    const adding = config.mode === "add";

    function findQueue() {
      const target = node.queue ? RED.nodes.getNode(node.queue) : null;
      if (target && target.type === QUEUE_TYPE && typeof target.setReleaseCount === "function") {
        return target;
      }
      return null;
    }

    // The status repeats for every command; only changes are published.
    let lastStatus = "";
    function showStatus(status) {
      const key = JSON.stringify(status);
      if (key !== lastStatus) {
        lastStatus = key;
        node.status(status);
      }
    }

    let missingShown = false;
    function showMissingQueue() {
      missingShown = true;
      showStatus({ fill: "red", shape: "ring", text: RED._("msg-queue-control.status.no-queue") });
    }

    // Checked once all nodes exist, so that a control node whose queue was
    // deleted or disabled is visible in the editor before it is used.
    function onFlowsStarted() {
      if (findQueue() === null) {
        showMissingQueue();
      } else if (missingShown) {
        // The queue is back, for example after its flow was enabled again.
        missingShown = false;
        showStatus({});
      }
    }
    starting.add(onFlowsStarted);

    node.on("input", (msg, send, done) => {
      const target = findQueue();
      if (target === null) {
        showMissingQueue();
        done(new Error(RED._("msg-queue-control.errors.no-queue")));
        return;
      }
      try {
        missingShown = false;
        // With a fixed number any message is the command. Its content does
        // not count, least of all msg.reset: it is typically a processed
        // message that comes back and knows nothing of the queue.
        if (!fixed && Object.prototype.hasOwnProperty.call(msg, "reset")) {
          target.resetQueue(done);
          showStatus({ fill: "grey", shape: "dot", text: RED._("msg-queue-control.status.reset") });
          return;
        }
        const count = parseCount(fixed ? config.count : msg.payload);
        if (count === null) {
          done(
            new Error(
              fixed
                ? RED._("msg-queue-control.errors.invalid-count", { count: describe(config.count) })
                : RED._("msg-queue-control.errors.invalid-payload", { payload: describe(msg.payload) })
            )
          );
          return;
        }
        if (adding) {
          target.addReleaseCount(count, done);
        } else {
          target.setReleaseCount(count, done);
        }
        showStatus({ fill: "grey", shape: "dot", text: RED._(adding ? "msg-queue-control.status.more" : "msg-queue-control.status.count", { count }) });
      } catch (err) {
        done(err);
      }
    });

    node.on("close", () => {
      starting.remove(onFlowsStarted);
    });
  }

  RED.nodes.registerType("msg-queue control", MsgQueueControlNode);
};

module.exports.parseCount = parseCount;
