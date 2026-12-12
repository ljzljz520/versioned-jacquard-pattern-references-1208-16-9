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
} = require('./format');
const { crc32 } = require('./crc32');
const { tryDecodeUtf8 } = require('./utf8');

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
