'use strict';

// Whole-buffer reference decoder — the oracle for differential testing.
//
// This is intentionally a separate, simple implementation from src/parser.js:
// it uses DataView, it never streams, and it advances one byte at a time on any
// mismatch.  Its accepted-record tape is the ground truth that the streaming
// parser must reproduce for every chunking of the same bytes.

const {
  MAGIC0, MAGIC1, HEADER_SIZE, TRAILER_SIZE, MAX_PAYLOAD,
  T_OPEN, T_CLOSE, T_DECL, ROOT_ID,
} = require('../src/format');
const { crc32 } = require('../src/crc32');
const { tryDecodeUtf8 } = require('../src/utf8');

function decodeReference(raw) {
  const events = [];
  const faults = [];
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let p = 0;
  let rejected = 0;
  let rejectedBytes = 0;
  const n = raw.length;
  while (p < n) {
    if (p + HEADER_SIZE > n || raw[p] !== MAGIC0 || raw[p + 1] !== MAGIC1) {
      p++; rejectedBytes++; continue;
    }
    const type = raw[p + 2];
    if (type !== T_OPEN && type !== T_CLOSE && type !== T_DECL) {
      p++; rejectedBytes++; continue;
    }
    const len = dv.getUint32(p + 3, true);
    if (len > MAX_PAYLOAD) { p++; rejectedBytes++; continue; }
    const end = p + HEADER_SIZE + len + TRAILER_SIZE;
    if (end > n) { p++; rejectedBytes++; continue; }
    const stored = dv.getUint32(p + HEADER_SIZE + len, true);
    const calc = crc32(raw, p + 2, 5 + len);
    if (stored !== calc) { p++; rejectedBytes++; continue; }

    const o = p + HEADER_SIZE;
    let rec = null;
    if (type === T_OPEN) {
      if (len !== 20) { p++; rejectedBytes++; continue; }
      rec = {
        type, abs: p, end,
        instanceId: dv.getUint32(o, true),
        parentId: dv.getUint32(o + 4, true),
        openAbs: p,
        relOffset: dv.getUint32(o + 8, true),
        nameId: dv.getUint32(o + 12, true),
        citedVersion: dv.getUint32(o + 16, true),
      };
    } else if (type === T_CLOSE) {
      if (len !== 4) { p++; rejectedBytes++; continue; }
      rec = { type, abs: p, end, instanceId: dv.getUint32(o, true) };
    } else {
      if (len < 12) { p++; rejectedBytes++; continue; }
      const nameId = dv.getUint32(o, true);
      const version = dv.getUint32(o + 4, true);
      const nameLen = dv.getUint16(o + 8, true);
      const nameOff = o + 10;
      const metaLenOff = nameOff + nameLen;
      if (metaLenOff + 2 > p + HEADER_SIZE + len) { p++; rejectedBytes++; continue; }
      const metaLen = dv.getUint16(metaLenOff, true);
      if (metaLenOff + 2 + metaLen !== p + HEADER_SIZE + len) { p++; rejectedBytes++; continue; }
      const name = tryDecodeUtf8(raw.subarray(nameOff, nameOff + nameLen));
      const meta = tryDecodeUtf8(raw.subarray(metaLenOff + 2, metaLenOff + 2 + metaLen));
      if (name === null || meta === null) { p++; rejectedBytes++; continue; }
      rec = { type, abs: p, end, nameId, version, name, meta };
    }
    rec.seq = events.length;
    events.push(rec);
    rejected += 0;
    p = end;
  }
  return { events, rejected, rejectedBytes, faults };
}

module.exports = { decodeReference };
