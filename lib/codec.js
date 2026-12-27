"use strict";

// Codec 1 stores a V8 value. Codec 2 stores [message, errorFields] in a
// single V8 object graph. Each entry refers to an Error in that graph and
// lists its additional properties. Keeping both in one graph preserves
// identity even when a field points back to its Error or to the message.
const { types } = require("node:util");
const { EventEmitter } = require("node:events");
const { Stream } = require("node:stream");
const { MessagePort } = require("node:worker_threads");
const v8 = require("node:v8");

const CODEC_V8 = 1;
const CODEC_V8_ERROR_FIELDS = 2;
const DROP = Symbol("drop");
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const isError = Error.isError || types.isNativeError;

function childPath(parent, key) {
  return IDENTIFIER.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
}

function isClonedAsIs(value) {
  return (
    ArrayBuffer.isView(value) ||
    types.isArrayBuffer(value) ||
    types.isDate(value) ||
    types.isRegExp(value) ||
    (types.isBoxedPrimitive(value) && !types.isSymbolObject(value))
  );
}

function defineField(object, key, value, enumerable) {
  Object.defineProperty(object, key, { value, enumerable, writable: true, configurable: true });
}

function isArrayIndex(key, length) {
  return typeof key === "number" || (/^(0|[1-9]\d*)$/.test(key) && Number(key) < length);
}

function readProperty(object, key, parentPath, state, isArray = false) {
  let value;
  try {
    value = object[key];
  } catch (_) {
    value = DROP;
  }
  const type = typeof value;
  if (value === null || (type !== "object" && type !== "function" && type !== "symbol")) {
    return value;
  }
  const fieldPath = isArray && isArrayIndex(key, object.length) ? `${parentPath}[${key}]` : childPath(parentPath, key);
  if (value === DROP) {
    state.dropped.push(fieldPath);
    return DROP;
  }
  return sanitize(value, fieldPath, state);
}

function cannotStoreInstance(value) {
  if (value instanceof Stream || value instanceof MessagePort ||
      (value instanceof EventEmitter && EventEmitter.prototype.eventNames.call(value).length > 0)) {
    return true;
  }
  if (types.isPromise(value) || types.isWeakMap(value) || types.isWeakSet(value) ||
      types.isSharedArrayBuffer(value) || types.isSymbolObject(value) || types.isGeneratorObject(value) ||
      types.isMapIterator(value) || types.isSetIterator(value) || types.isKeyObject(value) || types.isCryptoKey(value)) {
    return true;
  }
  // These VM objects have no cross-realm util.types predicate. Their
  // state lives in internal slots and cannot be persisted in a V8 record.
  for (let proto = Object.getPrototypeOf(value); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const tag = Object.getOwnPropertyDescriptor(proto, Symbol.toStringTag)?.value;
    if (tag === "WeakRef" || tag === "FinalizationRegistry" || tag === "Array Iterator" || tag === "String Iterator" ||
        (typeof tag === "string" && tag.startsWith("WebAssembly."))) {
      return true;
    }
  }
  return false;
}

function copyError(value, valuePath, state) {
  const copy = new Error();
  state.seen.set(value, copy);
  // V8 selects the native Error subtype by its name. An own name is
  // restored with the other enumerable properties after deserialisation.
  const prototype = Object.getPrototypeOf(value);
  copy.name = (prototype && Reflect.get(prototype, "name", value)) || "Error";
  delete copy.stack;

  const isAggregate = copy.name === "AggregateError";
  const keys = new Set(["message", "stack", "cause", ...Object.keys(value)]);
  if (isAggregate) {
    keys.add("errors");
  }
  const fields = [];
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      continue;
    }
    const clean = readProperty(value, key, valuePath, state);
    if (clean === DROP) {
      continue;
    }
    if (key === "message" || key === "stack") {
      defineField(copy, key, clean, descriptor.enumerable);
    }
    // A native cause can refer to an outer object or the error itself.
    // Restore it after decoding, when all referenced objects exist.
    if (descriptor.enumerable || key === "cause" || (isAggregate && key === "errors")) {
      fields.push([key, clean, descriptor.enumerable]);
    }
  }
  if (fields.length > 0 || isAggregate) {
    state.errorFields.push([copy, fields, isAggregate]);
  }
  return copy;
}

function sanitize(value, valuePath, state) {
  const type = typeof value;
  if (type === "function" || type === "symbol") {
    state.dropped.push(valuePath);
    return DROP;
  }
  if (type !== "object" || value === null || isClonedAsIs(value)) {
    return value;
  }
  if (state.seen.has(value)) {
    return state.seen.get(value);
  }
  if (isError(value)) {
    return copyError(value, valuePath, state);
  }
  if (types.isMap(value)) {
    const copy = new Map();
    state.seen.set(value, copy);
    for (const [key, item] of value) {
      const cleanKey = sanitize(key, `${valuePath}<key>`, state);
      const cleanItem = sanitize(item, `${valuePath}<value>`, state);
      if (cleanKey !== DROP && cleanItem !== DROP) {
        copy.set(cleanKey, cleanItem);
      }
    }
    return copy;
  }
  if (types.isSet(value)) {
    const copy = new Set();
    state.seen.set(value, copy);
    for (const item of value) {
      const cleanItem = sanitize(item, `${valuePath}<value>`, state);
      if (cleanItem !== DROP) {
        copy.add(cleanItem);
      }
    }
    return copy;
  }

  const unsupported = types.isProxy(value) || types.isArgumentsObject(value) || types.isModuleNamespaceObject(value) || types.isExternal(value);
  const isArray = !unsupported && Array.isArray(value);
  const prototype = unsupported ? null : Object.getPrototypeOf(value);
  // Ordinary records (including those from a Function node's own realm)
  // and custom class instances are copied by their own enumerable keys.
  if (unsupported || (!isArray && prototype !== null && Object.getPrototypeOf(prototype) !== null && cannotStoreInstance(value))) {
    state.dropped.push(valuePath);
    state.seen.set(value, DROP);
    return DROP;
  }
  const keys = Object.keys(value);
  // Indices precede other enumerable keys. Build dense arrays separately:
  // preallocated holes make V8 write an explicit index for every value.
  if (isArray && keys.length === value.length && keys.at(-1) === String(keys.length - 1)) {
    const copy = [];
    state.seen.set(value, copy);
    for (let index = 0; index < keys.length; index++) {
      const item = readProperty(value, index, valuePath, state, true);
      copy.push(item === DROP ? undefined : item);
    }
    return copy;
  }
  const copy = isArray ? new Array(value.length) : Object.create(null);
  state.seen.set(value, copy);
  const reported = state.dropped.length;
  let kept = 0;
  for (const key of keys) {
    let item = readProperty(value, key, valuePath, state, isArray);
    if (item === DROP) {
      if (!isArray || !isArrayIndex(key, value.length)) {
        continue;
      }
      item = undefined;
    }
    kept += 1;
    if (isArray && key === "__proto__") {
      defineField(copy, key, item, true);
    } else {
      copy[key] = item;
    }
  }
  if (!isArray && kept === 0 && keys.length > 0 && value !== state.root) {
    // Nothing in this object could be stored, as in the response object of
    // an "http in" node. An empty object in its place would look usable to
    // the nodes that receive the message. Nothing refers to the copy yet: a
    // reference from inside would have been kept.
    state.dropped.length = reported;
    state.dropped.push(valuePath);
    state.seen.set(value, DROP);
    return DROP;
  }
  return copy;
}

function encode(msg) {
  const state = { root: msg, dropped: [], seen: new Map(), errorFields: [] };
  const clean = sanitize(msg, "msg", state);
  if (clean === DROP) {
    throw new Error("the message itself cannot be stored");
  }
  if (state.errorFields.length > 0) {
    return { codec: CODEC_V8_ERROR_FIELDS, buffer: v8.serialize([clean, state.errorFields]), dropped: state.dropped };
  }
  return { codec: CODEC_V8, buffer: v8.serialize(clean), dropped: state.dropped };
}

function decode(buffer, codec) {
  if (codec === CODEC_V8) {
    return v8.deserialize(buffer);
  }
  if (codec !== CODEC_V8_ERROR_FIELDS) {
    throw new Error(`unknown message codec ${codec}`);
  }
  const [msg, errors] = v8.deserialize(buffer);
  for (const [error, fields, isAggregate] of errors) {
    if (!isError(error)) {
      throw new Error("invalid error entry in message");
    }
    if (isAggregate) {
      // Supported V8 versions deserialize an AggregateError as an Error.
      Object.setPrototypeOf(error, AggregateError.prototype);
    }
    for (const [key, value, enumerable] of fields) {
      defineField(error, key, value, enumerable);
    }
  }
  return msg;
}

module.exports = { encode, decode, CODEC_V8 };
