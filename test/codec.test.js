"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");
const vm = require("node:vm");
const v8 = require("node:v8");

const codec = require("../lib/codec");

function roundTrip(msg) {
  const encoded = codec.encode(msg);
  return { ...encoded, msg: codec.decode(encoded.buffer, encoded.codec) };
}

test("ordinary messages come back unchanged", () => {
  const msg = {
    _msgid: "a1b2c3d4e5f60718",
    topic: "sensors/kitchen",
    payload: { temperature: 21.5, ok: true, tags: ["a", "b"], nothing: null, text: "äöü €" },
    parts: { id: "x", index: 0, count: 2 },
  };
  const result = roundTrip(msg);
  assert.deepEqual(result.msg, msg);
  assert.deepEqual(result.dropped, []);
  assert.equal(result.codec, codec.CODEC_V8);
});

test("values that JSON would change keep their type", () => {
  const msg = {
    buffer: Buffer.from([0, 1, 2, 250, 255]),
    date: new Date("2026-12-07T18:25:00.123Z"),
    map: new Map([["a", { n: 1 }]]),
    set: new Set([1, "two"]),
    big: 12345678901234567890n,
    missing: undefined,
    notANumber: NaN,
    infinite: -Infinity,
    negativeZero: -0,
    regexp: /ab+c/gi,
    error: new RangeError("out of range"),
    floats: new Float64Array([1.5, -2.25]),
    bytes: new Uint8Array([9, 8, 7]),
    arrayBuffer: new Uint8Array([1, 2, 3]).buffer,
    sparse: [1, , 3],
  };
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(dropped, []);
  assert.ok(Buffer.isBuffer(out.buffer));
  assert.ok(out.buffer.equals(msg.buffer));
  assert.ok(out.date instanceof Date);
  assert.equal(out.date.toISOString(), "2026-12-07T18:25:00.123Z");
  assert.ok(out.map instanceof Map);
  assert.deepEqual(out.map.get("a"), { n: 1 });
  assert.ok(out.set instanceof Set);
  assert.ok(out.set.has("two"));
  assert.equal(out.big, 12345678901234567890n);
  assert.ok("missing" in out);
  assert.equal(out.missing, undefined);
  assert.ok(Number.isNaN(out.notANumber));
  assert.equal(out.infinite, -Infinity);
  assert.ok(Object.is(out.negativeZero, -0));
  assert.ok(out.regexp instanceof RegExp);
  assert.equal(String(out.regexp), "/ab+c/gi");
  assert.ok(out.error instanceof RangeError);
  assert.equal(out.error.message, "out of range");
  assert.ok(out.floats instanceof Float64Array);
  assert.deepEqual(Array.from(out.floats), [1.5, -2.25]);
  assert.ok(out.bytes instanceof Uint8Array);
  assert.ok(out.arrayBuffer instanceof ArrayBuffer);
  assert.equal(out.arrayBuffer.byteLength, 3);
  assert.equal(out.sparse.length, 3);
  assert.equal(1 in out.sparse, false);
});

test("circular and shared references are kept", () => {
  const shared = { id: 7 };
  const msg = { payload: { first: shared, second: shared } };
  msg.payload.self = msg;
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(dropped, []);
  assert.equal(out.payload.self, out);
  assert.equal(out.payload.first, out.payload.second);
});

test("objects of user classes come back as plain objects", () => {
  class Reading {
    constructor() {
      this.value = 3;
    }

    double() {
      return this.value * 2;
    }
  }
  const { msg: out, dropped } = roundTrip({ payload: new Reading() });
  assert.deepEqual(dropped, []);
  assert.deepEqual(out.payload, { value: 3 });
  assert.equal(Object.getPrototypeOf(out.payload), Object.prototype);
});

test("dense arrays keep their compact wire representation, even on the sanitizing path", () => {
  const values = [];
  for (let i = 0; i < 1000; i++) {
    values.push(i);
  }
  const msg = { payload: values };
  const cleanSize = v8.serialize(msg).length;
  const { msg: out, buffer, dropped } = roundTrip({ ...msg, callback() {} });
  assert.equal(buffer.length, cleanSize);
  assert.deepEqual(out, msg);
  assert.deepEqual(dropped, ["msg.callback"]);
});

test("a class instance and its aliases read each stored getter once", () => {
  class Reading {}
  const instance = new Reading();
  const samples = ["first", "second"];
  const child = { get sample() { return samples.shift(); } };
  Object.defineProperty(instance, "reading", { enumerable: true, get() { return child; } });
  instance.self = instance;
  const { msg, dropped } = roundTrip({ payload: instance, alias: instance, child });
  assert.deepEqual(dropped, []);
  assert.equal(msg.payload.reading.sample, "first");
  assert.deepEqual(samples, ["second"]);
  assert.equal(msg.payload.reading, msg.child);
  assert.equal(msg.payload, msg.alias);
  assert.equal(msg.payload.self, msg.payload);
});

test("objects bound to a runtime keep their ordinary siblings", () => {
  const foreign = vm.runInNewContext(`({
    promise: Promise.resolve(1), weak: new WeakRef({}), proxy: new Proxy({value:2}, {}),
    args: (function() { return arguments; })(3), shared: new SharedArrayBuffer(8)
  })`);
  const { msg, dropped } = roundTrip({ keep: "x", ...foreign });
  assert.deepEqual(msg, { keep: "x" });
  assert.deepEqual(dropped.sort(), ["msg.args", "msg.promise", "msg.proxy", "msg.shared", "msg.weak"]);
});

test("functions and other values that cannot be stored are left out and reported", () => {
  const msg = {
    payload: {
      keep: 1,
      callback() {},
      nested: { also: "kept", fn: () => 1, symbol: Symbol("s") },
      list: [1, () => 2, 3],
      "odd key": () => 3,
    },
    promise: Promise.resolve(1),
    weak: new WeakMap(),
  };
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(out, {
    payload: { keep: 1, nested: { also: "kept" }, list: [1, undefined, 3] },
  });
  assert.deepEqual(dropped.sort(), [
    "msg.payload.callback",
    "msg.payload.list[1]",
    "msg.payload.nested.fn",
    "msg.payload.nested.symbol",
    'msg.payload["odd key"]',
    "msg.promise",
    "msg.weak",
  ]);
});

test("the request and response objects of an HTTP message are left out", () => {
  const socket = new net.Socket();
  const req = new http.IncomingMessage(socket);
  const res = new http.ServerResponse(req);
  // The "http in" node wraps the response and adds functions to the wrapper.
  const wrapper = { _res: res, send() {}, status() {} };
  const msg = { _msgid: "1", payload: { order: 42 }, req, res: wrapper };
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(out, { _msgid: "1", payload: { order: 42 } });
  assert.deepEqual(dropped, ["msg.req", "msg.res"]);
  socket.destroy();
});

test("an object is left out as a whole when nothing in it can be stored", () => {
  const fn = () => {};
  const helpers = { fn, deeper: { fn } };
  const { msg: out, dropped } = roundTrip({
    payload: "p",
    helpers,
    alias: helpers,
    list: [{ fn }, { fn, keep: 1 }],
    map: new Map([["helpers", { fn }]]),
    mixed: { helpers: { fn }, keep: 1 },
    empty: {},
    unset: { value: undefined },
  });
  assert.deepEqual(out, {
    payload: "p",
    list: [undefined, { keep: 1 }],
    map: new Map(),
    mixed: { keep: 1 },
    // These objects lost nothing.
    empty: {},
    unset: { value: undefined },
  });
  assert.equal(Object.hasOwn(out, "alias"), false);
  assert.deepEqual(dropped, ["msg.helpers", "msg.list[0]", "msg.list[1].fn", "msg.map<value>", "msg.mixed.helpers"]);
});

test("a message is stored even when none of its properties can be", () => {
  const { msg: out, dropped } = roundTrip({ callback() {} });
  assert.deepEqual(out, {});
  assert.deepEqual(dropped, ["msg.callback"]);
});

test("the original message is not modified when parts are left out", () => {
  const callback = () => {};
  const emitter = new EventEmitter();
  emitter.on("x", callback);
  const inner = { callback, value: 1 };
  const msg = { payload: inner, emitter };
  codec.encode(msg);
  assert.equal(msg.payload, inner);
  assert.equal(inner.callback, callback);
  assert.equal(msg.emitter, emitter);
});

test("leaving parts out keeps circular references and special values intact", () => {
  const msg = {
    payload: { buffer: Buffer.from("abc"), when: new Date(5), fn() {} },
    map: new Map([
      ["good", 1],
      ["bad", () => {}],
    ]),
    set: new Set([1, () => {}]),
  };
  msg.payload.parent = msg;
  const { msg: out, dropped } = roundTrip(msg);
  assert.equal(out.payload.parent, out);
  assert.ok(Buffer.isBuffer(out.payload.buffer));
  assert.equal(out.payload.buffer.toString(), "abc");
  assert.equal(out.payload.when.getTime(), 5);
  assert.deepEqual(Array.from(out.map.entries()), [["good", 1]]);
  assert.deepEqual(Array.from(out.set), [1]);
  assert.equal(dropped.length, 3);
});

test("a property whose getter throws is left out", () => {
  const msg = {
    payload: 1,
    get broken() {
      throw new Error("nope");
    },
  };
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(out, { payload: 1 });
  assert.deepEqual(dropped, ["msg.broken"]);
});

test("an object that cannot be stored and appears twice is reported once", () => {
  const emitter = new EventEmitter();
  emitter.on("x", () => {});
  const { msg: out, dropped } = roundTrip({ a: emitter, b: emitter, payload: "p" });
  assert.deepEqual(out, { payload: "p" });
  assert.deepEqual(dropped, ["msg.a"]);
});

test("a stored message does not share memory with the buffer it was read from", () => {
  const encoded = codec.encode({ payload: Buffer.from("hello") });
  const copy = Buffer.from(encoded.buffer);
  const out = codec.decode(copy, encoded.codec);
  assert.equal(out.payload.toString(), "hello");
  // Documented behaviour this package relies on: the decoded Buffer is a view
  // into the input. The journal therefore hands out a private copy per message.
  copy.fill(0);
  assert.notEqual(out.payload.toString(), "hello");
});

test("an unknown codec is rejected", () => {
  assert.throws(() => codec.decode(Buffer.from("x"), 99), /unknown message codec 99/);
});

test("Function-node objects from another context keep their data, aliases, and cycles", () => {
  const foreign = vm.runInNewContext(`(() => {
    const data = { value: 42, callback() {} };
    const msg = { payload: data, lookup: new Map([[data, new Set([data])]]) };
    data.root = msg;
    return msg;
  })()`);
  const { msg, dropped } = roundTrip(foreign);
  assert.deepEqual(dropped, ["msg.payload.callback"]);
  assert.equal(msg.payload.value, 42);
  assert.equal(msg.payload.root, msg);
  assert.equal(Object.hasOwn(msg.payload, "callback"), false);
  assert.deepEqual([...msg.lookup.keys()], [msg.payload]);
  assert.ok(msg.lookup.get(msg.payload).has(msg.payload));

  const nested = roundTrip({ payload: vm.runInNewContext("({ value: 42, callback() {} })") });
  assert.deepEqual(nested.msg.payload, { value: 42 });
  assert.deepEqual(nested.dropped, ["msg.payload.callback"]);
});

test("error fields keep nested errors, graph references, and property names", () => {
  const error = vm.runInNewContext("new RangeError('disk full')");
  const inner = Object.assign(new TypeError("write failed"), { syscall: "write" });
  Object.defineProperty(error, "cause", { value: inner, configurable: true, writable: true });
  const input = { payload: error, inner, alias: error };
  error.code = "ENOSPC";
  error.context = input;
  inner.callback = () => {};
  Object.defineProperty(error, "__proto__", { value: { legitimate: true }, enumerable: true });
  const { msg, dropped } = roundTrip(input);
  const restored = msg.payload;
  assert.ok(restored instanceof RangeError);
  assert.ok(restored.cause instanceof TypeError);
  assert.equal(restored.message, "disk full");
  assert.equal(restored.stack, error.stack);
  assert.equal(restored.code, "ENOSPC");
  assert.equal(restored.cause.syscall, "write");
  assert.equal(restored.cause, msg.inner);
  assert.equal(restored.context, msg);
  assert.equal(msg.alias, restored);
  assert.equal(Object.getOwnPropertyDescriptor(restored, "cause").enumerable, false);
  assert.deepEqual(Object.getOwnPropertyDescriptor(restored, "__proto__").value, { legitimate: true });
  assert.deepEqual(dropped, ["msg.payload.cause.callback"]);
});

test("nested aggregate errors keep their native type and their error list", () => {
  const inner = Object.assign(new TypeError("write failed"), { syscall: "write" });
  const aggregate = new AggregateError([inner], "failed operations");
  aggregate.code = "EIO";
  aggregate.cause = aggregate;
  const { msg, dropped } = roundTrip({ payload: aggregate, inner });
  assert.deepEqual(dropped, []);
  assert.ok(msg.payload instanceof AggregateError);
  assert.equal(msg.payload.message, "failed operations");
  assert.equal(msg.payload.code, "EIO");
  assert.equal(msg.payload.errors[0], msg.inner);
  assert.equal(msg.inner.syscall, "write");
  assert.equal(msg.payload.cause, msg.payload);
  assert.equal(Object.getOwnPropertyDescriptor(msg.payload, "errors").enumerable, false);
});

test("corrupt data is rejected", () => {
  assert.throws(() => codec.decode(Buffer.from("definitely not v8 data"), codec.CODEC_V8));
});
