(function(){
var __mods={},__cache={};
function __req(name){if(__cache[name])return __cache[name].exports;
var m={exports:{}};__cache[name]=m;__mods[name](m,m.exports,__req);return m.exports;}
__mods['format']=function(module,exports,require){
'use strict';

// "花带" (band) wire format.
//
// Frame:  'F' 'R' | type u8 | payloadLen u32le | payload | crc32 u32le
// crc32 covers type, payloadLen and payload (not the magic).
//
// Record types:
//   OPEN  0x01  instanceId u32 | parentId u32 | relOffset u32 |
//               nameId u32 | citedVersion u32
//   CLOSE 0x02  instanceId u32
//   DECL  0x03  nameId u32 | version u32 | nameLen u16 | name (utf8) |
//               metaLen u16 | meta (utf8)
//
// All integers are little-endian. parentId 0xFFFFFFFF means "root".
// relOffset is the distance from the end of the parent's OPEN frame to this
// OPEN frame, written by the encoder. Frame acceptance depends on the magic
// pair, type, length bounds and CRC -- never on relOffset -- so a byte-level
// deletion shifts real positions but does not invalidate otherwise intact
// frames. A relOffset mismatch is surfaced as a boundary fault and the true
// boundary is the offset observed by the parser.

const MAGIC0 = 0x46; // 'F'
const MAGIC1 = 0x52; // 'R'
const HEADER_SIZE = 7;
const TRAILER_SIZE = 4;
const MAX_PAYLOAD = 1 << 20;

const T_OPEN = 1;
const T_CLOSE = 2;
const T_DECL = 3;

const ROOT_ID = 0xffffffff;
const UNKNOWN_OFF = 0xffffffff;

const TYPE_NAME = ['?', 'OPEN', 'CLOSE', 'DECL'];

function frameSize(payloadLen) {
  return HEADER_SIZE + payloadLen + TRAILER_SIZE;
}

function payloadLenOf(type, payload) {
  switch (type) {
    case T_CLOSE:
      return 4;
    case T_OPEN:
      return 20;
    case T_DECL:
      return 4 + 4 + 2 + payload.nameBytes.length + 2 + payload.metaBytes.length;
    default:
      throw new Error('unknown record type ' + type);
  }
}

const utf8Encoder = new TextEncoder();

function encodeDeclPayload(nameId, version, name, meta) {
  const nameBytes = utf8Encoder.encode(name);
  const metaBytes = utf8Encoder.encode(meta);
  const len = 4 + 4 + 2 + nameBytes.length + 2 + metaBytes.length;
  const out = new Uint8Array(len);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, nameId >>> 0, true);
  dv.setUint32(4, version >>> 0, true);
  dv.setUint16(8, nameBytes.length, true);
  out.set(nameBytes, 10);
  const metaLenOff = 10 + nameBytes.length;
  dv.setUint16(metaLenOff, metaBytes.length, true);
  out.set(metaBytes, metaLenOff + 2);
  return out;
}

module.exports = {
  MAGIC0, MAGIC1, HEADER_SIZE, TRAILER_SIZE, MAX_PAYLOAD,
  T_OPEN, T_CLOSE, T_DECL, ROOT_ID, UNKNOWN_OFF, TYPE_NAME,
  frameSize, payloadLenOf, encodeDeclPayload, utf8Encoder,
};

};
__mods['crc32']=function(module,exports,require){
'use strict';

// CRC-32 (IEEE 802.3), table-driven. Fast enough to run once per record
// and cheap to keep correct: the record framing depends on it.

const TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  TABLE[n] = c;
}

class Crc32 {
  constructor() {
    this.c = -1; // 0xffffffff
  }
  reset() {
    this.c = -1;
    return this;
  }
  update(buf, off, len) {
    if (off === undefined) off = 0;
    if (len === undefined) len = buf.length - off;
    let c = this.c;
    const t = TABLE;
    const end = off + len;
    for (let i = off; i < end; i++) {
      c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    this.c = c;
    return this;
  }
  value() {
    return (this.c ^ -1) >>> 0;
  }
  hex() {
    const v = this.value();
    let s = v.toString(16);
    while (s.length < 8) s = '0' + s;
    return s;
  }
}

function crc32(buf, off, len) {
  return new Crc32().update(buf, off, len).value();
}

module.exports = { Crc32, crc32, TABLE };

};
__mods['utf8']=function(module,exports,require){
'use strict';

// Shared UTF-8 codecs. The decoder is fatal: a record that passed CRC but
// contains an invalid byte sequence is a structural fault, not text.

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Encoder = new TextEncoder();

function decodeUtf8(bytes) {
  return utf8Decoder.decode(bytes);
}

function tryDecodeUtf8(bytes) {
  try {
    return utf8Decoder.decode(bytes);
  } catch (e) {
    return null;
  }
}

module.exports = { utf8Decoder, utf8Encoder, decodeUtf8, tryDecodeUtf8 };

};
__mods['parser']=function(module,exports,require){
'use strict';

// Streaming, incremental band parser.
//
// The parser never keeps the whole band in memory: frames are consumed from
// fixed-size chunks, a bounded carry window holds at most one frame plus the
// resync lookahead. Corrupt or truncated frames (including damage that removes
// magic bytes, rewrites lengths, or cuts UTF-8 multibyte sequences in half) are
// skipped byte by byte until the next frame that starts on a magic pair and
// passes CRC. Every emitted record carries its absolute start/end offsets and
// a sequence number; nothing emitted depends on chunking, so chunk sizes can be
// anything from 1 byte to the whole band and the event stream is identical.

const {
  MAGIC0, MAGIC1, HEADER_SIZE, TRAILER_SIZE, MAX_PAYLOAD,
  T_OPEN, T_CLOSE, T_DECL, ROOT_ID, UNKNOWN_OFF,
} = __req('format');
const { crc32 } = __req('crc32');
const { tryDecodeUtf8 } = __req('utf8');

const CHUNK = 16 * 1024;
const RESYNC_LOOKAHEAD = 64;

class BandParser {
  constructor(onRecord) {
    this.onRecord = onRecord || null;
    this.buf = new Uint8Array(CHUNK);
    this.len = 0;        // valid bytes in buf
    this.absBase = 0;    // absolute offset of buf[0]
    this.pos = 0;        // parse cursor within buf
    this.eof = false;
    this.seq = 0;
    this.nAccepted = 0;
    this.nRejected = 0;
    this.nRejectedBytes = 0;
    this.frames = 0;
    this._frame = null;
  }

  // ---- frame decoding -----------------------------------------------------

  // Returns 1 if a plausible frame header starts at p, 0 if the bytes there
  // cannot start a frame, -1 if fewer than HEADER_SIZE bytes remain (need more).
  _headerOk(p) {
    const b = this.buf;
    if (this.len - p < 2) {
      // One trailing byte can only be a valid prefix if it is MAGIC0.
      return b[p] === MAGIC0 ? -1 : 0;
    }
    if (b[p] !== MAGIC0 || b[p + 1] !== MAGIC1) return 0;
    if (this.len - p < HEADER_SIZE) return -1;
    const type = b[p + 2];
    if (type !== T_OPEN && type !== T_CLOSE && type !== T_DECL) return 0;
    // read u32le without DataView allocation
    const len = (b[p + 3] | (b[p + 4] << 8) | (b[p + 5] << 16) | (b[p + 6] << 24)) >>> 0;
    if (len > MAX_PAYLOAD) return 0;
    return 1;
  }

  _payloadLen(p) {
    const b = this.buf;
    return (b[p + 3] | (b[p + 4] << 8) | (b[p + 5] << 16) | (b[p + 6] << 24)) >>> 0;
  }

  _crcOk(p, len) {
    const end = p + HEADER_SIZE + len + TRAILER_SIZE;
    if (end > this.len) return -1; // not enough bytes yet
    const type = this.buf[p + 2];
    const h = crc32(this.buf, p + 2, 5 + len);
    const b = this.buf;
    const t = p + HEADER_SIZE + len;
    const stored = (b[t] | (b[t + 1] << 8) | (b[t + 2] << 16) | (b[t + 3] << 24)) >>> 0;
    return h === stored ? 1 : 0;
  }

  // Attempts to decode a frame whose magic + header are present at p.
  // Returns: 1 accepted (this._frame set), 0 rejected (CRC/structural), -1 need more bytes.
  _tryDecode(p) {
    const type = this.buf[p + 2];
    const len = this._payloadLen(p);
    const crc = this._crcOk(p, len);
    if (crc === -1) return -1;
    if (crc === 0) return 0;
    const payloadOff = p + HEADER_SIZE;
    const payloadEnd = payloadOff + len;
    const abs = this.absBase + p;
    let rec;
    if (type === T_OPEN) {
      if (len !== 20) return 0;
      const b = this.buf;
      const o = payloadOff;
      const instanceId = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
      const parentId = (b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24)) >>> 0;
      const relOffset = (b[o + 8] | (b[o + 9] << 8) | (b[o + 10] << 16) | (b[o + 11] << 24)) >>> 0;
      const nameId = (b[o + 12] | (b[o + 13] << 8) | (b[o + 14] << 16) | (b[o + 15] << 24)) >>> 0;
      const citedVersion = (b[o + 16] | (b[o + 17] << 8) | (b[o + 18] << 16) | (b[o + 19] << 24)) >>> 0;
      rec = {
        type, abs, end: abs + HEADER_SIZE + len + TRAILER_SIZE,
        instanceId, parentId, openAbs: abs, relOffset,
        nameId, citedVersion,
      };
    } else if (type === T_CLOSE) {
      if (len !== 4) return 0;
      const b = this.buf;
      const o = payloadOff;
      const instanceId = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
      rec = { type, abs, end: abs + HEADER_SIZE + len + TRAILER_SIZE, instanceId };
    } else {
      if (len < 12) return 0;
      const b = this.buf;
      const o = payloadOff;
      const nameId = (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
      const version = (b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24)) >>> 0;
      const nameLen = b[o + 8] | (b[o + 9] << 8);
      const nameOff = o + 10;
      const metaLenOff = nameOff + nameLen;
      if (metaLenOff + 2 > payloadEnd) return 0;
      const metaLen = b[metaLenOff] | (b[metaLenOff + 1] << 8);
      if (metaLenOff + 2 + metaLen !== payloadEnd) return 0;
      // Decode as UTF-8; a byte range cut at a frame boundary would have failed
      // CRC anyway, so malformed sequences here are a structural fault.
      const name = tryDecodeUtf8(b.subarray(nameOff, nameOff + nameLen));
      if (name === null) return 0;
      const meta = tryDecodeUtf8(b.subarray(metaLenOff + 2, metaLenOff + 2 + metaLen));
      if (meta === null) return 0;
      rec = {
        type, abs, end: abs + HEADER_SIZE + len + TRAILER_SIZE,
        nameId, version, name, meta,
      };
    }
    rec.seq = this.seq++;
    this.nAccepted++;
    this._frame = rec;
    return 1;
  }

  // ---- buffer management --------------------------------------------------

  _compact() {
    if (this.pos === 0) return;
    const remaining = this.len - this.pos;
    if (remaining > 0) this.buf.copyWithin(0, this.pos, this.len);
    this.absBase += this.pos;
    this.len = remaining;
    this.pos = 0;
  }

  _ensure(need) {
    if (this.len + need <= this.buf.length) return;
    let cap = this.buf.length;
    const want = this.len + need;
    while (cap < want) cap *= 2;
    // Cap growth hard: one frame is bounded by MAX_PAYLOAD, and the carry
    // window must not exceed that plus one chunk under any input.
    const hardCap = MAX_PAYLOAD + 48 + CHUNK;
    if (cap > hardCap) cap = hardCap;
    if (want > cap) return; // caller decides whether that is fatal
    const next = new Uint8Array(cap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  // ---- public API ---------------------------------------------------------

  // Feed bytes. `chunk` may be any length. Records are delivered through
  // onRecord synchronously as soon as their CRC passes.
  write(chunk) {
    if (this.eof) throw new Error('write after end');
    let off = 0;
    while (off < chunk.length) {
      this._compact();
      if (this.len === this.buf.length) {
        // No free space: the frame at the cursor needs more than the buffer
        // holds. Grow up to the hard carry bound, then fail loudly.
        const need = Math.min(chunk.length - off, 64 * 1024);
        this._ensure(need);
        if (this.len === this.buf.length) throw new Error('parser carry window exhausted');
      }
      let take = chunk.length - off;
      const free = this.buf.length - this.len;
      if (take > free) take = free;
      this.buf.set(chunk.subarray(off, off + take), this.len);
      this.len += take;
      off += take;
      this._drain();
    }
  }

  end() {
    if (this.eof) return;
    this.eof = true;
    this._drain();
    // A trailing partial/corrupt frame is rejected; count its bytes.
    if (this.pos < this.len) {
      this.nRejectedBytes += this.len - this.pos;
      this.nRejected++;
      this.pos = this.len;
    }
    this._compact();
  }

  _drain() {
    for (;;) {
      const p = this.pos;
      if (p >= this.len) return;
      const hs = this._headerOk(p);
      if (hs === -1) {
        // A valid prefix of a frame: wait for the next chunk (at EOF the
        // tail is rejected below).
        if (!this.eof) return;
        this._rejectFrom(p);
        return;
      }
      if (hs === 0) {
        this._resyncFrom(p + 1);
        continue;
      }
      const state = this._tryDecode(p);
      if (state === -1) {
        // Header is complete but the frame body has not fully arrived, or the
        // claimed length exceeds the carry bound. Wait unless at EOF.
        if (!this.eof) {
          const need = HEADER_SIZE + this._payloadLen(p) + TRAILER_SIZE;
          if (need <= MAX_PAYLOAD + 48) return;
        }
        this._resyncFrom(p + 1);
        continue;
      }
      if (state === 0) {
        // Magic pair but bad CRC/structure: resync from the next byte, so
        // overlapping or nested magic pairs are still discovered.
        this._resyncFrom(p + 1);
        continue;
      }
      const rec = this._frame;
      this.pos = p + HEADER_SIZE + this._payloadLen(p) + TRAILER_SIZE;
      if (this.onRecord) this.onRecord(rec);
    }
  }

  // Advance the cursor to the next plausible magic pair at or after `start`,
  // dropping the intervening bytes. A trailing lone MAGIC0 is retained.
  _resyncFrom(start) {
    const b = this.buf;
    const limit = this.len - 1;
    let next = -1;
    for (let q = start; q < limit; q++) {
      if (b[q] === MAGIC0 && b[q + 1] === MAGIC1) { next = q; break; }
    }
    if (next === -1) {
      const keepTail = this.len > 0 && b[this.len - 1] === MAGIC0 ? 1 : 0;
      this._rejectTo(this.len - keepTail);
      return;
    }
    this._rejectTo(next);
  }

  _rejectTo(to) {
    if (to > this.pos) {
      this.nRejectedBytes += to - this.pos;
      this.nRejected++;
      this.pos = to;
    }
  }

  _rejectFrom(p) {
    this._rejectTo(this.len);
  }
}

module.exports = { BandParser, CHUNK };

};
__mods['huabook']=function(module,exports,require){
'use strict';

// "花书" (HuaBook): replay state for one band, stored column-wise.
//
// A floral node opens with a reference to (nameId, citedVersion).  Names may
// be declared several times with different versions, and the declaration
// usually arrives *after* the reference.  A reference is pending exactly when
// its (nameId, version) has no declaration yet: the pending list is derived
// from the instance columns and the declaration table, never stored twice, so
// it is automatically consistent with whatever prefix has been fed.  A
// declaration therefore fills exactly the slots that cite its own version and
// nothing else; a late newer version cannot fill slots that cited an older one.
// A declaration may also arrive before any citation; those slots are born
// resolved.
//
// Nesting is validated at byte granularity.  The OPEN/CLOSE bracket stack is
// the authoritative structure a reader walks; the parentId and relOffset in
// the frame are cross-checks.  A frame deleted by byte damage therefore cannot
// orphan a whole subtree, and the mismatch surfaces as a boundary fault.
//
// Storage: per-instance fields live in parallel typed arrays indexed by a
// dense row number; a u32->row open-addressing table resolves instance ids.
// A closed flower retains ~36 bytes, so a band with hundreds of thousands of
// flowers stays far inside the memory budget.  Declarations are indexed by
// nameId -> version and are the only string-bearing state.

const { T_OPEN, T_CLOSE, T_DECL, ROOT_ID } = __req('format');

const NO_ROW = -1;
const NO_ABS = 0xffffffff;

class U32Column {
  constructor(cap) {
    this.a = new Uint32Array(cap || 1024);
    this.n = 0;
  }
  push(v) {
    if (this.n === this.a.length) {
      const b = new Uint32Array(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[this.n++] = v;
  }
  get(i) { return this.a[i]; }
  set(i, v) { this.a[i] = v; }
}

function imulHash(x) {
  // Fibonacci hashing on u32; odd multiplier keeps full width.
  return Math.imul(x >>> 0, 0x9e3779b1) >>> 0;
}


class HuaBook {
  constructor() {
    // instance columns (row order = opening order)
    this.inst = new U32Column(1024);
    this.nameId = new U32Column(1024);
    this.version = new U32Column(1024);
    this.parent = new U32Column(1024);
    this.openAbs = new U32Column(1024);
    this.openEnd = new U32Column(1024);
    this.relOffset = new U32Column(1024);
    this.closeAbs = new U32Column(1024);
    this.depth = new U32Column(1024);

    // instanceId -> row (open addressing, stores row+1 so 0 means empty)
    this.table = new Uint32Array(2048);
    this.tableMask = 2047;
    this.tableCount = 0;

    // nameId -> { versions: DeclRec[], latestVersion, latest }
    // Small arrays instead of a Map per name: real bands have 1-4 versions per
    // name, and tens of thousands of one-entry Maps dominate the heap.
    this.names = new Map();
    this.interned = new Map();

    // Pending slots are not indexed separately: a slot is pending exactly when
    // its (nameId, citedVersion) has no declaration yet.  Reconstructing the
    // pending list from the instance columns is therefore always consistent
    // with the current prefix and costs no extra state while streaming.

    this.stack = []; // open instance ids, innermost last

    this.counts = { open: 0, close: 0, decl: 0, nestedOpen: 0, maxDepth: 0 };
    this.bytes = 0;
    this.records = 0;
    this.faultCounts = new Map();
    this.faultSamples = [];
  }

  // ---- instance index -----------------------------------------------------

  _find(id) {
    const t = this.table;
    const mask = this.tableMask;
    let i = imulHash(id) & mask;
    for (;;) {
      const v = t[i];
      if (v === 0) return NO_ROW;
      if (this.inst.a[v - 1] === id) return v - 1;
      i = (i + 1) & mask;
    }
  }

  _growTable() {
    const old = this.table;
    let cap = old.length * 2;
    const t = new Uint32Array(cap);
    const mask = cap - 1;
    const inst = this.inst.a;
    const n = this.tableCount;
    for (let r = 0; r < n; r++) {
      const id = inst[r];
      let i = imulHash(id) & mask;
      while (t[i] !== 0) i = (i + 1) & mask;
      t[i] = r + 1;
    }
    this.table = t;
    this.tableMask = mask;
  }

  _insert(id, row) {
    if ((this.tableCount + 1) * 10 >= this.table.length * 6) this._growTable();
    const t = this.table;
    const mask = this.tableMask;
    let i = imulHash(id) & mask;
    while (t[i] !== 0) i = (i + 1) & mask;
    t[i] = row + 1;
    this.tableCount++;
  }

  _row(id) { return this._find(id); }

  // ---- faults (counts, plus a bounded sample) -----------------------------

  _fault(kind, detail) {
    this.faultCounts.set(kind, (this.faultCounts.get(kind) || 0) + 1);
    if (this.faultSamples.length < 64) this.faultSamples.push({ kind, detail });
  }

  totalFaults() {
    let n = 0;
    for (const v of this.faultCounts.values()) n += v;
    return n;
  }

  // ---- replay -------------------------------------------------------------

  apply(rec) {
    this.records++;
    this.bytes = rec.end;
    switch (rec.type) {
      case T_OPEN: return this._open(rec);
      case T_CLOSE: return this._close(rec);
      case T_DECL: return this._decl(rec);
      default: this._fault('unknown_type', rec.type); return null;
    }
  }

  _open(rec) {
    const id = rec.instanceId;
    if (this._find(id) !== NO_ROW) {
      this._fault('duplicate_instance', id);
      return null;
    }
    const parentId = rec.parentId;

    // Resolve the effective parent: the parent the frame names if it is known,
    // otherwise the innermost bracket opened so far (a damaged stream may have
    // lost the parent frame while keeping its children intact).
    let parentRow = NO_ROW;
    if (parentId !== ROOT_ID) {
      parentRow = this._find(parentId);
      if (parentRow === NO_ROW) {
        this._fault('orphan_parent_ref', { instanceId: id, parentId });
      }
    }
    const stackTop = this.stack.length ? this.stack[this.stack.length - 1] : ROOT_ID;

    if (parentRow !== NO_ROW) {
      const expected = this.openEnd.get(parentRow) + rec.relOffset;
      if (rec.abs !== expected) {
        this._fault('offset_mismatch', {
          instanceId: id, openAbs: rec.abs, expected, relOffset: rec.relOffset,
        });
      }
      if (stackTop !== parentId) {
        this._fault('nesting_order_violation', {
          instanceId: id, parentId, stackTop,
        });
      }
    } else if (parentId === ROOT_ID && stackTop !== ROOT_ID) {
      this._fault('root_open_while_nested', { instanceId: id, depth: this.stack.length });
    }

    let effectiveParent;
    if (parentRow !== NO_ROW) effectiveParent = parentId;
    else if (stackTop !== ROOT_ID) effectiveParent = stackTop;
    else effectiveParent = ROOT_ID;

    let depth = 1;
    if (effectiveParent !== ROOT_ID) {
      const pr = this._find(effectiveParent);
      if (pr !== NO_ROW) depth = this.depth.get(pr) + 1;
      else depth = this.stack.length + 1;
      this.counts.nestedOpen++;
    }
    if (depth > this.counts.maxDepth) this.counts.maxDepth = depth;

    const row = this.inst.n;
    this.inst.push(id);
    this.nameId.push(rec.nameId);
    this.version.push(rec.citedVersion);
    this.parent.push(effectiveParent);
    this.openAbs.push(rec.abs);
    this.openEnd.push(rec.end);
    this.relOffset.push(rec.relOffset);
    this.closeAbs.push(NO_ABS);
    this.depth.push(depth);
    this._insert(id, row);
    this.counts.open++;

    // Every reference is stored; whether it is pending is derived from the
    // declaration table at query time, so a late declaration fills exactly the
    // slots that cite its (nameId, version) and nothing else.
    this.stack.push(id);
    return row;
  }

  _close(rec) {
    const id = rec.instanceId;
    const row = this._find(id);
    if (row === NO_ROW) { this._fault('close_without_open', id); return null; }
    const top = this.stack[this.stack.length - 1];
    if (this.closeAbs.get(row) !== NO_ABS) {
      this._fault('duplicate_close', id);
      return null;
    }
    this.closeAbs.set(row, rec.abs);
    if (top !== id) {
      this._fault('close_out_of_order', { instanceId: id, top });
      const at = this.stack.lastIndexOf(id);
      if (at >= 0) this.stack.splice(at, 1);
    } else {
      this.stack.pop();
    }
    this.counts.close++;
    return row;
  }

  _declOf(nameId, version) {
    const entry = this.names.get(nameId);
    if (!entry) return undefined;
    const vs = entry.versions;
    for (let i = 0; i < vs.length; i++) {
      if (vs[i].version === version) return vs[i];
    }
    return undefined;
  }

  // Repeated declarations (same-name versions, bulk re-issues) otherwise keep
  // one copy of identical text per slot.  Interning keeps a single canonical
  // string per distinct value; the map holds exactly the strings it canonicalises,
  // so it never costs more than one copy each.
  _intern(s) {
    let v = this.interned.get(s);
    if (v === undefined) { this.interned.set(s, s); v = s; }
    return v;
  }

  _decl(rec) {
    const { nameId, version } = rec;
    let entry = this.names.get(nameId);
    if (!entry) {
      entry = { nameId, versions: [], latestVersion: -1, latest: null };
      this.names.set(nameId, entry);
    }
    let v = null;
    for (let i = 0; i < entry.versions.length; i++) {
      if (entry.versions[i].version === version) { v = entry.versions[i]; break; }
    }
    if (!v) {
      v = {
        version, name: this._intern(rec.name), meta: this._intern(rec.meta),
        declAbs: rec.abs, declEnd: rec.end, count: 1,
      };
      entry.versions.push(v);
      if (version > entry.latestVersion) {
        entry.latestVersion = version;
        entry.latest = v;
      }
    } else {
      v.count++;
    }
    this.counts.decl++;
    return v;
  }

  // ---- queries ------------------------------------------------------------

  _pathOf(row) {
    const path = [];
    let pid = this.parent.get(row);
    let guard = 0;
    while (pid !== ROOT_ID && guard++ < 4096) {
      const pr = this._find(pid);
      if (pr === NO_ROW) break;
      path.push(pid);
      pid = this.parent.get(pr);
    }
    return path.reverse();
  }

  view(instanceId) {
    const row = this._find(instanceId);
    if (row === NO_ROW) return null;
    const nameId = this.nameId.get(row);
    const citedVersion = this.version.get(row);
    const decl = this._declOf(nameId, citedVersion);
    const closeAbs = this.closeAbs.get(row);
    const parentId = this.parent.get(row);
    return {
      instanceId,
      parentId: parentId === ROOT_ID ? null : parentId,
      parentPath: parentId === ROOT_ID ? [] : this._pathOf(row),
      nameId,
      citedVersion,
      depth: this.depth.get(row),
      relOffset: this.relOffset.get(row),
      openAbs: this.openAbs.get(row),
      openEnd: this.openEnd.get(row),
      closeAbs: closeAbs === NO_ABS ? null : closeAbs,
      closeEnd: -1,
      status: decl ? 'cited' : 'pending',
      versionInfo: decl
        ? {
            version: decl.version, name: decl.name, meta: decl.meta,
            declAbs: decl.declAbs, declEnd: decl.declEnd, declCount: decl.count,
            isLatest: this.names.get(nameId).latestVersion === decl.version,
          }
        : null,
      pendingKey: decl ? null : nameId + ':' + citedVersion,
    };
  }

  instanceIds() {
    return this.inst.a.subarray(0, this.inst.n);
  }

  views() {
    const out = new Array(this.inst.n);
    for (let r = 0; r < this.inst.n; r++) out[r] = this.view(this.inst.a[r]);
    return out;
  }

  pendingList() {
    const out = [];
    const n = this.inst.n;
    for (let r = 0; r < n; r++) {
      const nameId = this.nameId.get(r);
      const version = this.version.get(r);
      if (this._declOf(nameId, version)) continue;
      out.push({
        key: nameId + ':' + version, nameId, citedVersion: version,
        instanceId: this.inst.get(r), openAbs: this.openAbs.get(r),
        depth: this.depth.get(r),
      });
    }
    out.sort((a, b) => a.openAbs - b.openAbs);
    return out;
  }

  nameVersions(nameId) {
    const entry = this.names.get(nameId);
    if (!entry) return [];
    return entry.versions.slice()
      .sort((a, b) => a.version - b.version)
      .map((v) => ({
        version: v.version, name: v.name, meta: v.meta,
        declAbs: v.declAbs, declEnd: v.declEnd, declCount: v.count,
        isLatest: entry.latestVersion === v.version,
      }));
  }

  nameIds() {
    return Array.from(this.names.keys());
  }

  hasName(nameId) {
    return this.names.has(nameId);
  }

  summary() {
    let pending = 0;
    const n = this.inst.n;
    for (let r = 0; r < n; r++) {
      if (!this._declOf(this.nameId.get(r), this.version.get(r))) pending++;
    }
    return {
      records: this.records, bytes: this.bytes,
      open: this.counts.open, close: this.counts.close, decl: this.counts.decl,
      nestedOpen: this.counts.nestedOpen, maxDepth: this.counts.maxDepth,
      openAtEnd: this.stack.length, pending,
      names: this.names.size, faults: this.totalFaults(),
    };
  }

  faultBreakdown() {
    return Object.fromEntries(this.faultCounts);
  }
}

module.exports = { HuaBook };

};
__mods['session']=function(module,exports,require){
'use strict';

// Read-pattern window session: the engine the UI talks to.
//
// A session owns one band (or a concatenated stream), a streaming parser and a
// HuaBook.  Feeding it is incremental: `push(bytes)` may be called with any
// chunking, and `click(instanceId)` returns the version info, expansion
// position and pending status for that flower centre at the current prefix.
// The answer depends only on the bytes fed so far, never on chunk boundaries.

const { BandParser } = __req('parser');
const { HuaBook } = __req('huabook');

class ReadSession {
  constructor(options = {}) {
    this.book = new HuaBook();
    this.parser = new BandParser((rec) => {
      this.book.apply(rec);
      this._onRecord(rec);
    });
    this.listeners = new Set();
    this.byteCount = 0;
    this.lastEventIndex = 0;
    if (options.onRecord) this.listeners.add(options.onRecord);
  }

  _onRecord(rec) {
    for (const fn of this.listeners) fn(rec, this);
  }

  onEvent(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  push(chunk) {
    this.byteCount += chunk.length;
    this.parser.write(chunk);
    return this;
  }

  end() {
    this.parser.end();
    return this;
  }

  // The read-pattern window payload for one flower centre.
  click(instanceId) {
    const v = this.book.view(instanceId);
    if (!v) return null;
    return {
      ...v,
      citedName: v.versionInfo ? v.versionInfo.name : null,
      isNameDeclared: this.book.hasName(v.nameId),
      pending: v.status === 'pending',
      pendingList: v.status === 'pending' ? this.book.pendingList() : [],
      band: this.book.summary(),
    };
  }

  // All flower centres currently known, cheaply (for rendering an index).
  instances() {
    const ids = this.book.instanceIds();
    const out = new Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const v = this.book.view(id);
      out[i] = {
        instanceId: id,
        nameId: v.nameId,
        citedVersion: v.citedVersion,
        status: v.status,
        depth: v.depth,
        openAbs: v.openAbs,
        openEnd: v.openEnd,
        closeAbs: v.closeAbs,
      };
    }
    return out;
  }

  pending() {
    return this.book.pendingList();
  }

  summary() {
    return this.book.summary();
  }

  faultBreakdown() {
    return this.book.faultBreakdown();
  }

  versions(nameId) {
    return this.book.nameVersions(nameId);
  }
}

module.exports = { ReadSession };

};
window.HuaEngine=__req("session");
})();