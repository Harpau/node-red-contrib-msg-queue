"use strict";

/*
 * Converts messages to and from the bytes stored in the journal.
 *
 * Messages are stored with the V8 serialisation format (the structured clone
 * algorithm). It keeps Buffers, typed arrays, Dates, Maps, Sets, BigInts,
 * undefined, NaN, Error objects and circular references intact, and Node.js
 * documents it as backward compatible and safe to store on disk.
 *
 * Values that cannot be cloned (functions, sockets, the req/res objects of an
 * HTTP request, ...) cannot survive a restart by their nature. They are left
 * out and reported, so the rest of the message is still stored.
 */

const v8 = require("node:v8");

const CODEC_V8 = 1;
const DROP = Symbol("drop");
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function childPath(parent, key) {
  return IDENTIFIER.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function isClonedAsIs(value) {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Error ||
    value instanceof Number ||
    value instanceof String ||
    value instanceof Boolean
  );
}

/**
 * Returns a copy of `value` without the parts that cannot be cloned. The
 * paths of the removed parts are appended to `dropped`.
 */
function sanitize(value, valuePath, dropped, seen) {
  const type = typeof value;
  if (type === "function" || type === "symbol") {
    dropped.push(valuePath);
    return DROP;
  }
  if (type !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (isClonedAsIs(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    seen.set(value, copy);
    for (let index = 0; index < value.length; index += 1) {
      if (index in value) {
        const item = sanitize(value[index], `${valuePath}[${index}]`, dropped, seen);
        // The position is kept so that the indexes of the other items stay valid.
        copy[index] = item === DROP ? undefined : item;
      }
    }
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map();
    seen.set(value, copy);
    for (const [key, item] of value) {
      const cleanKey = sanitize(key, `${valuePath}<key>`, dropped, seen);
      const cleanItem = sanitize(item, `${valuePath}<value>`, dropped, seen);
      if (cleanKey !== DROP && cleanItem !== DROP) {
        copy.set(cleanKey, cleanItem);
      }
    }
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set();
    seen.set(value, copy);
    for (const item of value) {
      const cleanItem = sanitize(item, `${valuePath}<value>`, dropped, seen);
      if (cleanItem !== DROP) {
        copy.add(cleanItem);
      }
    }
    return copy;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) {
    const copy = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) {
      let item;
      try {
        item = value[key];
      } catch (_) {
        dropped.push(childPath(valuePath, key));
        continue;
      }
      const cleanItem = sanitize(item, childPath(valuePath, key), dropped, seen);
      if (cleanItem !== DROP) {
        copy[key] = cleanItem;
      }
    }
    return copy;
  }
  // Instances of other classes (sockets, HTTP requests, ...) are kept when
  // they can be cloned as a whole and left out otherwise. Walking into them
  // would copy large internal object graphs that are useless after a restart.
  try {
    v8.serialize(value);
    seen.set(value, value);
    return value;
  } catch (_) {
    dropped.push(valuePath);
    seen.set(value, DROP);
    return DROP;
  }
}

/**
 * Serialises a message. Returns the bytes, the codec id and the paths of the
 * properties that had to be left out. Throws when the message cannot be
 * stored at all.
 */
function encode(msg) {
  try {
    return { codec: CODEC_V8, buffer: v8.serialize(msg), dropped: [] };
  } catch (firstError) {
    const dropped = [];
    const clean = sanitize(msg, "msg", dropped, new Map());
    if (clean === DROP || dropped.length === 0) {
      throw firstError;
    }
    return { codec: CODEC_V8, buffer: v8.serialize(clean), dropped };
  }
}

function decode(buffer, codec) {
  if (codec !== CODEC_V8) {
    throw new Error(`unknown message codec ${codec}`);
  }
  return v8.deserialize(buffer);
}

module.exports = { encode, decode, CODEC_V8 };
