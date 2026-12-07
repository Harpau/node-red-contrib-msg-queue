"use strict";

const QUEUE_TYPE = "msg-queue";

/**
 * Reads a release count from a payload. Accepts non-negative whole numbers
 * and strings that consist of digits only (as delivered by MQTT, HTTP or
 * dashboard inputs). Returns null for everything else.
 */
function parseCount(payload) {
  let value = payload;
  if (typeof value === "string") {
    const text = value.trim();
    if (!/^\d+$/.test(text)) {
      return null;
    }
    value = Number(text);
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
  function MsgQueueControlNode(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    node.name = config.name;
    node.queue = config.queue;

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
    let startListener = null;
    if (RED.events && typeof RED.events.on === "function") {
      startListener = () => {
        if (findQueue() === null) {
          showMissingQueue();
        } else if (missingShown) {
          // The queue is back, for example after its flow was enabled again.
          missingShown = false;
          showStatus({});
        }
      };
      RED.events.on("flows:started", startListener);
    }

    node.on("input", (msg, send, done) => {
      const target = findQueue();
      if (target === null) {
        showMissingQueue();
        done(new Error(RED._("msg-queue-control.errors.no-queue")));
        return;
      }
      try {
        if (Object.prototype.hasOwnProperty.call(msg, "reset")) {
          missingShown = false;
          target.resetQueue(done);
          showStatus({ fill: "grey", shape: "dot", text: RED._("msg-queue-control.status.reset") });
          return;
        }
        missingShown = false;
        const count = parseCount(msg.payload);
        if (count === null) {
          done(new Error(RED._("msg-queue-control.errors.invalid-payload", { payload: describe(msg.payload) })));
          return;
        }
        target.setReleaseCount(count, done);
        showStatus({ fill: "grey", shape: "dot", text: RED._("msg-queue-control.status.count", { count }) });
      } catch (err) {
        done(err);
      }
    });

    node.on("close", () => {
      if (startListener !== null) {
        RED.events.removeListener("flows:started", startListener);
        startListener = null;
      }
    });
  }

  RED.nodes.registerType("msg-queue control", MsgQueueControlNode);
};

module.exports.parseCount = parseCount;
