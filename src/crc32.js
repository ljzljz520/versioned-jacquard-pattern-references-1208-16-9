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
