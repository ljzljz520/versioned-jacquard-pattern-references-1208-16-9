'use strict';

// Byte-level resync test.
//
// The corpus bands are lossless so a whole band replays to a balanced tape.
// This test deliberately corrupts them -- deleting magic bytes, splicing byte
// ranges, flipping length bytes, corrupting CRCs, cutting through UTF-8 code
// points and truncating tails -- then requires:
//
//   * the streaming parser, for every chunking from 1 byte up to the whole
//     band, to emit exactly the tape the whole-buffer reference decoder emits;
//   * the book to recover: an OPEN whose parent frame was destroyed must still
//     be clickable (orphan_parent_ref fault) rather than vanish;
//   * the pending list to remain consistent with the surviving declarations.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');
const { decodeReference } = require('../tools/reference');

const CORPUS = path.join(__dirname, '..', 'corpus');

function slim(ev) {
  switch (ev.type) {
    case 1:
      return ['O', ev.abs, ev.end, ev.instanceId, ev.parentId, ev.relOffset, ev.nameId, ev.citedVersion];
    case 2:
      return ['C', ev.abs, ev.end, ev.instanceId];
    default:
      return ['D', ev.abs, ev.end, ev.nameId, ev.version, ev.name, ev.meta];
  }
}

function stream(raw, chunks) {
  const out = [];
  const p = new BandParser((r) => out.push(r));
  let off = 0;
  let i = 0;
  while (off < raw.length) {
    const n = Math.min(chunks[i % chunks.length], raw.length - off);
    p.write(raw.subarray(off, off + n));
    off += n;
    i++;
  }
  p.end();
  return { events: out, parser: p };
}

function chunkingSets(len) {
  return [
    [len || 1],
    [1],
    [7],
    [64],
    [4093],
    [1, len, 2, len, 3],
    [len, 1, len - 1, 5],
  ];
}

// Deterministic mutations.  Each returns a new buffer plus a label.
function mutate(raw, seed) {
  const out = [];
  const rnd = (() => {
    let s = seed >>> 0 || 1;
    return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  })();
  const copy = () => Uint8Array.from(raw);

  // 1. delete a single byte somewhere
  {
    const b = copy();
    const at = 4 + (rnd() % (b.length - 8));
    const o = new Uint8Array(b.length - 1);
    o.set(b.subarray(0, at), 0); o.set(b.subarray(at + 1), at);
    out.push(['del1@' + at, o]);
  }
  // 2. delete a 40-byte span
  {
    const b = copy();
    const at = 4 + (rnd() % (b.length - 60));
    const len = 40;
    const o = new Uint8Array(b.length - len);
    o.set(b.subarray(0, at), 0); o.set(b.subarray(at + len), at);
    out.push(['span40@' + at, o]);
  }
  // 3. flip a length byte
  {
    const b = copy();
    const at = 7 + (rnd() % Math.min(400, b.length - 8));
    b[at] ^= 0xff;
    out.push(['flip@' + at, b]);
  }
  // 4. corrupt a CRC trailer byte
  {
    const b = copy();
    const at = 8 + (rnd() % (b.length - 16));
    b[at] ^= 0x01;
    out.push(['crc@' + at, b]);
  }
  // 5. cut through a multibyte UTF-8 char (delete one byte in a DECL name)
  {
    const b = copy();
    // find a byte >= 0xe0 with a following byte >= 0x80
    let at = -1;
    for (let i = 8; i < b.length - 2; i++) {
      if (b[i] >= 0xe0 && b[i + 1] >= 0x80) { at = i + 1; break; }
    }
    if (at > 0) {
      const o = new Uint8Array(b.length - 1);
      o.set(b.subarray(0, at), 0); o.set(b.subarray(at + 1), at);
      out.push(['utf8cut@' + at, o]);
    } else {
      b[8] ^= 0xff; out.push(['flip@8', b]);
    }
  }
  // 6. truncate the tail
  {
    const b = copy();
    const drop = 1 + (rnd() % Math.min(80, b.length - 8));
    out.push(['trunc' + drop, b.subarray(0, b.length - drop)]);
  }
  return out;
}

function main() {
  const index = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));
  let cases = 0;
  let chunkings = 0;
  let orphanRecovered = 0;
  // Sample bands across the corpus, plus the largest.
  const chosen = [];
  for (let i = 0; i < index.bands.length; i += 7) chosen.push(index.bands[i]);
  chosen.push(index.bands[index.bands.length - 1]);

  for (const band of chosen) {
    const raw = new Uint8Array(fs.readFileSync(path.join(CORPUS, band.rawPath)));
    const variants = mutate(raw, 0xabc000 + band.bandId.length + raw.length);
    for (const [label, bytes] of variants) {
      const refTape = decodeReference(bytes).events.map(slim);
      for (const chunks of chunkingSets(bytes.length)) {
        const got = stream(bytes, chunks);
        assert.deepStrictEqual(
          got.events.map(slim), refTape,
          `${band.bandId} ${label} chunking=${chunks.join('/')} diverged`,
        );
        chunkings++;
      }
      cases++;

      // Book must never lose a flower whose own OPEN frame survived.
      const book = new HuaBook();
      const p = new BandParser((r) => book.apply(r));
      p.write(bytes);
      p.end();
      const acceptedOpens = refTape.filter((t) => t[0] === 'O').length;
      assert.strictEqual(book.counts.open, acceptedOpens,
        `${band.bandId} ${label}: book kept ${book.counts.open}/${acceptedOpens} opens`);
      // Every accepted OPEN is clickable.
      for (const t of refTape) {
        if (t[0] === 'O') {
          assert.ok(book.view(t[3]), `${band.bandId} ${label}: instance ${t[3]} not clickable`);
        }
      }
      // Pending slots must all have no matching declaration.
      for (const slot of book.pendingList()) {
        const decl = book._declOf(slot.nameId, slot.citedVersion);
        assert.strictEqual(decl, undefined,
          `${band.bandId} ${label}: pending slot has a declaration`);
      }
      if (book.faultBreakdown().orphan_parent_ref) orphanRecovered++;
    }
  }
  console.log(`resync: ${cases} mutations x ${chunkings} chunkings, OK; ` +
    `${orphanRecovered} cases recovered an orphaned parent`);
  return { cases, chunkings };
}

if (require.main === module) main();
module.exports = { main, mutate, stream, slim };
