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
