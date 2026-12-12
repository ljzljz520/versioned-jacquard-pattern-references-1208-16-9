'use strict';

// Differential test: streaming parser vs whole-buffer reference decoder.
// For every corpus band, feed the same bytes with many chunkings (including
// 1-byte chunks and random cuts) and require an identical accepted-record tape.

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { BandParser } = require('../src/parser');
const { decodeReference } = require('../tools/reference');

const CORPUS = path.join(__dirname, '..', 'corpus');

function tapeOfStream(raw, chunker) {
  const out = [];
  const p = new BandParser((r) => out.push(r));
  let off = 0;
  while (off < raw.length) {
    const n = chunker(off);
    p.write(raw.subarray(off, off + n));
    off += n;
  }
  p.end();
  return { events: out, parser: p };
}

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

function chunkers(seed) {
  let s = seed >>> 0 || 7;
  const rnd = () => {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s;
  };
  return {
    whole: () => Infinity,
    one: () => 1,
    seven: () => 7,
    prime: () => 4093,
    random: () => 1 + (rnd() % 300),
  };
}

function main() {
  const index = JSON.parse(fs.readFileSync(path.join(CORPUS, 'manifest.json'), 'utf8'));
  let checked = 0;
  let events = 0;
  for (const band of index.bands) {
    const raw = fs.readFileSync(path.join(CORPUS, band.rawPath));
    const ref = decodeReference(raw);
    const refTape = ref.events.map(slim);
    for (const [name, fn] of Object.entries(chunkers(0x1234 + checked))) {
      const got = tapeOfStream(raw, fn);
      assert.deepStrictEqual(
        got.events.map(slim), refTape,
        `${band.bandId} chunking=${name} diverged from reference`,
      );
      checked++;
      events += got.events.length;
    }
  }
  console.log(`parser differential: ${checked} band/chunkings, ${events} events, OK`);
  return { checked, events };
}

if (require.main === module) main();
module.exports = { main, slim };
