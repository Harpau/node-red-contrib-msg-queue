"use strict";

/**
 * Lets any number of nodes wait for "flows:started" with a single listener
 * on RED.events. That emitter is shared by the whole runtime and keeps the
 * Node.js default of ten listeners per event: one listener per node would
 * print a warning about a memory leak in a larger flow.
 */
function flowsStarted(RED) {
  const callbacks = new Set();

  function onFlowsStarted() {
    // A callback may remove itself or, by stopping a node, another one.
    for (const callback of Array.from(callbacks)) {
      if (callbacks.has(callback)) {
        callback();
      }
    }
  }

  return {
    /** Returns false when the runtime has no events to wait for. */
    add(callback) {
      if (!RED.events || typeof RED.events.on !== "function") {
        return false;
      }
      if (callbacks.size === 0) {
        RED.events.on("flows:started", onFlowsStarted);
      }
      callbacks.add(callback);
      return true;
    },
    remove(callback) {
      if (callbacks.delete(callback) && callbacks.size === 0) {
        RED.events.removeListener("flows:started", onFlowsStarted);
      }
    },
  };
}

module.exports = { flowsStarted };
