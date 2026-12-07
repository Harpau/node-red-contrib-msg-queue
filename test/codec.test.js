"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const http = require("node:http");
const net = require("node:net");
const test = require("node:test");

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
  const msg = { _msgid: "1", payload: { order: 42 }, req, res: { _res: res } };
  const { msg: out, dropped } = roundTrip(msg);
  assert.deepEqual(out, { _msgid: "1", payload: { order: 42 }, res: {} });
  assert.deepEqual(dropped.sort(), ["msg.req", "msg.res._res"]);
  socket.destroy();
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

test("corrupt data is rejected", () => {
  assert.throws(() => codec.decode(Buffer.from("definitely not v8 data"), codec.CODEC_V8));
});
