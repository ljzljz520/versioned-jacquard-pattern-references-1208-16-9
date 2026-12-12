'use strict';

// Semantic tests for the reconstruction rules.
//
// 1. Same-name, different-version declarations must never cross-fill.
// 2. A late (out-of-order) declaration fills only the slots citing its exact
//    version, regardless of when it arrives.
// 3. Forward declarations (declaration before first citation) are claimed at
//    open time.
// 4. Nesting boundaries are byte exact and corrupt offsets surface as faults
//    without collapsing the rest of the stream.

const assert = require('assert');
const { BandParser } = require('../src/parser');
const { HuaBook } = require('../src/huabook');
const { BandWriter } = require('../tools/band-writer');

function run(raw) {
  const book = new HuaBook();
  const p = new BandParser((r) => book.apply(r));
  p.write(raw);
  p.end();
  return { book, parser: p };
}

// ---- 1 & 2: same name, two versions, reverse-order declaration ----
{
  const w = new BandWriter();
  // OPEN cites version 1 (old). Later a version 2 declaration arrives, then a
  // version 1 declaration; only the v1 declaration may fill it.
  const o1 = w.open(1, 0xffffffff, 42, 1);
  const o2 = w.open(2, 1, 42, 2);
  w.close(2);
  w.close(1);
  const d2 = w.decl(42, 2, '同名花', '行:2');
  const d1 = w.decl(42, 1, '同名花', '行:1');
  const { book } = run(w.bytes());

  const v1 = book.view(1);
  assert.strictEqual(v1.status, 'cited');
  assert.strictEqual(v1.versionInfo.version, 1);
  assert.strictEqual(v1.versionInfo.meta, '行:1');
  assert.strictEqual(v1.versionInfo.declAbs, d1.abs);

  const v2 = book.view(2);
  assert.strictEqual(v2.status, 'cited');
  assert.strictEqual(v2.versionInfo.version, 2);
  assert.strictEqual(v2.versionInfo.declAbs, d2.abs);

  // Nesting geometry exact.
  assert.strictEqual(v2.openAbs, o2.abs);
  assert.strictEqual(v2.depth, 2);
  assert.deepStrictEqual(v2.parentPath, [1]);
  assert.deepStrictEqual(book.pendingList(), []);
  assert.strictEqual(book.totalFaults(), 0);
}

// ---- 2b: newer version declared while old citation still pending ----
{
  const w = new BandWriter();
  w.open(1, 0xffffffff, 7, 1);   // cites v1
  w.close(1);
  w.open(2, 0xffffffff, 7, 2);   // cites v2
  w.close(2);
  w.decl(7, 2, '花', 'new');     // v2 arrives first
  const mid = run(w.bytes()).book;
  assert.strictEqual(mid.view(2).status, 'cited');
  assert.strictEqual(mid.view(1).status, 'pending', 'v2 must not fill v1 citation');
  assert.deepStrictEqual(mid.pendingList().map((p) => p.key), ['7:1']);

  const w2 = new BandWriter();
  w2.open(1, 0xffffffff, 7, 1);
  w2.close(1);
  w2.open(2, 0xffffffff, 7, 2);
  w2.close(2);
  w2.decl(7, 2, '花', 'new');
  w2.decl(7, 1, '花', 'old');
  const done = run(w2.bytes()).book;
  assert.strictEqual(done.view(1).versionInfo.meta, 'old');
  assert.strictEqual(done.view(2).versionInfo.meta, 'new');
  assert.deepStrictEqual(done.pendingList(), []);
}

// ---- 3: forward declaration claimed at open time ----
{
  const w = new BandWriter();
  w.decl(9, 3, '早声明', 'v3');
  w.open(1, 0xffffffff, 9, 3);
  w.close(1);
  const { book } = run(w.bytes());
  assert.strictEqual(book.view(1).status, 'cited');
  assert.strictEqual(book.view(1).versionInfo.version, 3);
}

// ---- 3b: a v3 citation opened before v3 but after v2 still waits for v3 ----
{
  const w = new BandWriter();
  w.decl(9, 2, 'n', 'v2');
  w.open(1, 0xffffffff, 9, 3);
  w.close(1);
  const mid = run(w.bytes()).book;
  assert.strictEqual(mid.view(1).status, 'pending');
  w.decl(9, 3, 'n', 'v3');
  const fin = run(w.bytes()).book;
  assert.strictEqual(fin.view(1).status, 'cited');
  assert.strictEqual(fin.view(1).versionInfo.meta, 'v3');
}

// ---- 4: corrupt relative offset surfaces as fault, frame still accepted ----
{
  const w = new BandWriter();
  const o1 = w.open(1, 0xffffffff, 5, 1);
  const o2 = w.open(2, 1, 5, 1);
  w.close(2);
  w.close(1);
  w.decl(5, 1, 'f', 'm');
  const raw = w.bytes().slice();
  // Corrupt relOffset inside the child's OPEN payload, then fix the CRC so the
  // frame remains structurally valid but geometrically inconsistent.
  const off = o2.abs + 7 + 8;
  raw[off] ^= 0x01;
  const { crc32 } = require('../src/crc32');
  const len = 20;
  const crc = crc32(raw, o2.abs + 2, 5 + len);
  const t = o2.abs + 7 + len;
  raw[t] = crc & 0xff; raw[t + 1] = (crc >>> 8) & 0xff;
  raw[t + 2] = (crc >>> 16) & 0xff; raw[t + 3] = (crc >>> 24) & 0xff;
  const { book } = run(raw);
  assert.ok(book.faultSamples.some((f) => f.kind === 'offset_mismatch'), 'expected offset_mismatch');
  // The true boundary is the observed offset, not the corrupt one.
  assert.strictEqual(book.view(2).openAbs, o2.abs);
}

console.log('semantics: OK');
