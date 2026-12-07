"use strict";

const zlib = require("node:zlib");

let table = null;

function buildTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
}

/**
 * CRC-32 (IEEE 802.3) in plain JavaScript. Used on Node.js versions that do
 * not provide zlib.crc32 (before 22.2.0).
 */
function crc32js(data, value = 0) {
  if (table === null) {
    table = buildTable();
  }
  let c = ~value >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    c = table[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return ~c >>> 0;
}

const crc32 = typeof zlib.crc32 === "function" ? (data, value = 0) => zlib.crc32(data, value) : crc32js;

module.exports = { crc32, crc32js };
