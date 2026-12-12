'use strict';

// Band encoder used by the corpus generator and by tests that need to build
// small synthetic bands. Frames are appended through `push*` methods; the
// encoder tracks open instances so it can compute byte-exact parent-relative
// offsets for nested openings.

const {
  MAGIC0, MAGIC1, T_OPEN, T_CLOSE, T_DECL, ROOT_ID, encodeDeclPayload,
} = require('../src/format');
const { crc32 } = require('../src/crc32');

class BandWriter {
  constructor() {
    this.parts = [];
    this.offset = 0;
    this.openEnd = new Map(); // instanceId -> absolute end of its OPEN frame
    this.openOrder = [];      // stack
    this.written = [];        // ground-truth records, in order
  }

  _frame(type, payload) {
    const total = 7 + payload.length + 4;
    const out = new Uint8Array(total);
    out[0] = MAGIC0;
    out[1] = MAGIC1;
    out[2] = type;
    const len = payload.length;
    out[3] = len & 0xff;
    out[4] = (len >>> 8) & 0xff;
    out[5] = (len >>> 16) & 0xff;
    out[6] = (len >>> 24) & 0xff;
    out.set(payload, 7);
    const crc = crc32(out, 2, 5 + len);
    const t = 7 + len;
    out[t] = crc & 0xff;
    out[t + 1] = (crc >>> 8) & 0xff;
    out[t + 2] = (crc >>> 16) & 0xff;
    out[t + 3] = (crc >>> 24) & 0xff;
    const abs = this.offset;
    this.parts.push(out);
    this.offset += total;
    return { abs, end: abs + total };
  }

  // parentId must be currently open; root uses ROOT_ID. Returns the record.
  open(instanceId, parentId, nameId, citedVersion) {
    if (instanceId >>> 0 === ROOT_ID) throw new Error('reserved instance id');
    if (this.openEnd.has(instanceId)) throw new Error('duplicate instance ' + instanceId);
    let relOffset;
    if (parentId >>> 0 === ROOT_ID) {
      relOffset = 0;
      if (this.openOrder.length !== 0) throw new Error('root open while nested');
    } else {
      const parentEnd = this.openEnd.get(parentId >>> 0);
      if (parentEnd === undefined) throw new Error('parent not open: ' + parentId);
      if (this.openOrder[this.openOrder.length - 1] !== (parentId >>> 0)) {
        throw new Error('nested open must target the innermost open parent');
      }
      relOffset = this.offset - parentEnd;
    }
    const payload = new Uint8Array(20);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, instanceId >>> 0, true);
    dv.setUint32(4, parentId >>> 0, true);
    dv.setUint32(8, relOffset >>> 0, true);
    dv.setUint32(12, nameId >>> 0, true);
    dv.setUint32(16, citedVersion >>> 0, true);
    const f = this._frame(T_OPEN, payload);
    if (f.abs !== this.offset - (f.end - f.abs)) throw new Error('offset accounting');
    this.openEnd.set(instanceId >>> 0, f.end);
    this.openOrder.push(instanceId >>> 0);
    const rec = {
      type: T_OPEN, abs: f.abs, end: f.end,
      instanceId: instanceId >>> 0, parentId: parentId >>> 0,
      openAbs: f.abs, relOffset, nameId: nameId >>> 0, citedVersion: citedVersion >>> 0,
    };
    this.written.push(rec);
    return rec;
  }

  close(instanceId) {
    const id = instanceId >>> 0;
    if (!this.openEnd.has(id)) throw new Error('close of closed/unknown instance');
    if (this.openOrder[this.openOrder.length - 1] !== id) throw new Error('close out of order');
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, id, true);
    const f = this._frame(T_CLOSE, payload);
    this.openOrder.pop();
    this.openEnd.delete(id);
    const rec = { type: T_CLOSE, abs: f.abs, end: f.end, instanceId: id };
    this.written.push(rec);
    return rec;
  }

  decl(nameId, version, name, meta) {
    const payload = encodeDeclPayload(nameId >>> 0, version >>> 0, name, meta);
    const f = this._frame(T_DECL, payload);
    const rec = {
      type: T_DECL, abs: f.abs, end: f.end,
      nameId: nameId >>> 0, version: version >>> 0, name, meta,
    };
    this.written.push(rec);
    return rec;
  }

  bytes() {
    const out = new Uint8Array(this.offset);
    let p = 0;
    for (const part of this.parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  }
}

module.exports = { BandWriter };
