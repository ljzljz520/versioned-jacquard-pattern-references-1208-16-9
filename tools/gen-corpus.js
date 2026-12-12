'use strict';

// Deterministic corpus generator for the 60 replay bands.
//
// Each band mixes:
//   * the same floral name declared at several versions (old/new look-alikes),
//   * forward declarations that arrive before any citation,
//   * out-of-order declarations that arrive long after the citation (and
//     sometimes after a newer version was already declared),
//   * nested flowers up to a modest depth,
//   * incidents appended to the stream: truncation, magic-byte deletion,
//     payload corruption, and UTF-8 multibyte cuts.
//
// The generator also emits the ground-truth event tape (one line per accepted
// record) interleaved with the damage applied to the raw bytes, and a manifest
// registering each band's name/version declarations.  `bandcheck` replays the
// raw bytes and must reproduce the tape exactly.

const fs = require('fs');
const path = require('path');
const { BandWriter } = require('./band-writer');
const { decodeReference } = require('./reference');

// ---- deterministic PRNG (xorshift128, seeded per band) ----
class Rng {
  constructor(seed) {
    this.s = [seed >>> 0 || 1, 0x9e3779b9, 0x243f6a88, 0xb7e15162];
    for (let i = 0; i < 8; i++) this.next();
  }
  next() {
    let x = this.s[0], y = this.s[1], z = this.s[2], w = this.s[3];
    const t = x ^ (x << 11);
    x = y; y = z; z = w;
    w = (w ^ (w >>> 19)) ^ (t ^ (t >>> 8));
    this.s[0] = x >>> 0; this.s[1] = y >>> 0; this.s[2] = z >>> 0; this.s[3] = w >>> 0;
    return this.s[3] / 0x100000000;
  }
  int(n) { return Math.floor(this.next() * n); }
  pick(arr) { return arr[this.int(arr.length)]; }
  chance(p) { return this.next() < p; }
}

const FIRST = ['樱', '梅', '兰', '菊', '荷', '桂', '棠', '杏', '桃', '榴', '薇', '栀',
  '蓉', '鹃', '茱', '芍', '萱', '蓼', '蓟', '芜', '蘅', '菱', '蒲', '莲'];
const SECOND = ['花', '芯', '纹', '瓣', '珠', '络', '结', '绣', '团', '纹'];
const SURNAMES = ['沈', '顾', '陆', '苏', '谢', '叶', '宋', '秦', '许', '唐'];
const CRAFTS = ['苏绣', '湘绣', '蜀绣', '粤绣', '京绣', '瓯绣'];
const MILLS = ['云锦坊', '天工局', '织造司', '染翠斋', '绛云轩', '锦官城'];
const BATIK = ['蜡染', '扎染', '夹缬', '蓝印花'];

function makeNames(rng, count) {
  const out = [];
  const seen = new Set();
  while (out.length < count) {
    const base = rng.pick(FIRST) + rng.pick(SECOND);
    if (seen.has(base) && rng.chance(0.85)) continue; // deliberately allow collisions
    seen.add(base);
    out.push(base);
  }
  return out;
}

function metaFor(rng, name, version) {
  const parts = [
    '坊:' + rng.pick(MILLS),
    '工:' + rng.pick(SURNAMES),
    '法:' + rng.pick(CRAFTS.concat(BATIK)),
    '色:' + rng.pick(['朱', '靛', '赭', '翠', '缃', '绛']),
    '幅:' + (30 + rng.int(60)),
    '行:' + version,
  ];
  return parts.join(';');
}

// Build one band.  Returns { raw: Uint8Array, tape, manifest, damage }.
function buildBand(seed, layout) {
  const rng = new Rng(seed);
  const w = new BandWriter();
  const nameList = makeNames(rng, layout.names);
  const nameIds = nameList.map((_, i) => layout.nameIdBase + i);

  // Which versions exist per name, and which one is "current".
  const versions = nameList.map((nm, i) => {
    const k = 1 + rng.int(layout.maxVersions);
    const vs = [];
    for (let v = 1; v <= k; v++) vs.push(v);
    return vs;
  });
  const names = nameList.map((nm, i) => ({
    nameId: nameIds[i], name: nm, versions: versions[i],
    // Some names also get cited at a version that is never declared, leaving
    // a genuinely unmet pending slot in the final state (the "待补清单").
    ghostVersion: i % 5 === 0 ? versions[i].length + 100 : 0,
  }));

  // Declaration scheduling: each *declared* (name, version) gets a target
  // position in the record stream.  Most are after first citation, some before.
  const declPlan = [];
  for (const n of names) {
    for (const v of n.versions) {
      declPlan.push({
        nameId: n.nameId, version: v, name: n.name,
        at: rng.int(layout.records),
        early: rng.chance(layout.earlyDeclRate),
        done: false,
      });
    }
  }
  declPlan.sort((a, b) => a.at - b.at);

  // In "early" plans, force emission before record 0 so the reference is a
  // forward reference to an existing declaration.
  for (const d of declPlan) if (d.early) d.at = 0;

  let tape = [];
  const manifest = { names: [], decls: [] };
  let nextInstance = layout.instanceBase || 1;
  const openStack = []; // { id, nameId, citedVersion, openEndAbs, childCount, depth }
  let declCursor = 0;
  let recNo = 0;

  const emitTape = (rec, extra) => {
    const line = {
      n: tape.length,
      abs: rec.abs,
      end: rec.end,
      ...extra,
    };
    tape.push(line);
  };

  const flushDeclsUpTo = (limit) => {
    while (declCursor < declPlan.length && declPlan[declCursor].at <= limit) {
      const d = declPlan[declCursor++];
      if (d.done) continue;
      d.done = true;
      // Interleave the two newest versions so a fresh version can arrive
      // before the cited older one is declared.
      const rec = w.decl(d.nameId, d.version, d.name, metaFor(rng, d.name, d.version));
      manifest.decls.push({
        nameId: d.nameId, version: d.version, name: d.name,
        declAbs: rec.abs, declEnd: rec.end,
      });
      emitTape(rec, { type: 'DECL', nameId: d.nameId, version: d.version });
    }
  };

  while (recNo < layout.records || openStack.length > 0) {
    flushDeclsUpTo(recNo);
    const canOpen = openStack.length < layout.maxDepth;
    const wantNested = openStack.length > 0 && rng.chance(layout.nestRate);
    const shouldClose = openStack.length > 0 &&
      (!canOpen || (!wantNested && rng.chance(layout.closeRate)));

    if (shouldClose) {
      const top = openStack.pop();
      const rec = w.close(top.id);
      emitTape(rec, { type: 'CLOSE', instanceId: top.id });
      recNo++;
      continue;
    }

    if (canOpen && (openStack.length === 0 || wantNested || !shouldClose)) {
      // Choose the reference: mostly a current flower, sometimes a stale or
      // not-yet-declared version to create look-alike ambiguity.
      const n = rng.pick(names);
      let version;
      if (n.ghostVersion && rng.chance(0.04)) {
        version = n.ghostVersion; // never declared -> stays pending
      } else if (rng.chance(layout.staleCiteRate) && n.versions.length > 1) {
        version = n.versions[rng.int(n.versions.length - 1)]; // never the newest
      } else {
        version = n.versions[n.versions.length - 1];
      }
      const parent = openStack.length ? openStack[openStack.length - 1] : null;
      const parentId = parent ? parent.id : 0xffffffff;
      const id = nextInstance++;
      const rec = w.open(id, parentId, n.nameId, version);
      const depth = parent ? parent.depth + 1 : 1;
      openStack.push({
        id, nameId: n.nameId, citedVersion: version, openEndAbs: rec.end, depth,
      });
      emitTape(rec, {
        type: 'OPEN', instanceId: id, parentId,
        nameId: n.nameId, citedVersion: version, depth,
      });
      recNo++;
      continue;
    }

    // Nothing else to do this round: declare the next planned entry.
    flushDeclsUpTo(recNo + 1);
    recNo++;
  }
  // Drain any declarations planned past the record count.
  flushDeclsUpTo(Infinity);

  const raw = w.bytes();
  const damage = applyDamage(rng, raw, tape, layout);
  // Ground-truth tape is what an independent whole-buffer decoder accepts
  // from the *damaged* bytes, not what the writer intended.  Damage can remove
  // a frame; the tape must reflect the surviving stream.
  const ref = decodeReference(damage.raw);
  const cleanTape = tape;
  tape = ref.events;

  // Rebuild the declaration manifest from the surviving bytes so offsets match
  // exactly what a replay will observe after damage.
  manifest.decls = [];
  for (const rec of tape) {
    if (rec.type === 3) {
      manifest.decls.push({
        nameId: rec.nameId, version: rec.version, name: rec.name,
        declAbs: rec.abs, declEnd: rec.end,
      });
    }
  }

  manifest.bandId = layout.bandId;
  manifest.nameIdBase = layout.nameIdBase;
  manifest.rawBytes = damage.raw.length;
  manifest.tapeRecords = tape.length;
  manifest.preDamageTapeRecords = cleanTape.length;
  manifest.damage = damage.log;
  manifest.rejectedStarts = ref.rejected;
  return { raw: damage.raw, tape, manifest, damage: damage.log, preDamageTape: cleanTape };
}

// Byte-surgery incidents.  A "cut" models a partial flush: bytes at/after a
// chosen offset vanish from a contiguous window; since framing is CRC bound,
// the parser resyncs at the next intact magic pair.  Other incidents flip a
// single header/magic byte, rewrite a length, or truncate the tail.
function applyDamage(rng, raw, tape, layout) {
  const log = [];
  let out = raw;
  const incidents = layout.incidents | 0;
  for (let i = 0; i < incidents; i++) {
    const kind = rng.pick(['delete_magic', 'flip_len', 'truncate_tail', 'cut_span', 'flip_crc', 'utf8_cut']);
    const before = out;
    if (kind === 'delete_magic' && out.length > 16) {
      const at = 8 + rng.int(out.length - 16);
      out = concat(out.subarray(0, at), out.subarray(at + 1));
      log.push({ kind, at, removed: 1 });
    } else if (kind === 'flip_len' && out.length > 24) {
      const at = 7 + rng.int(Math.min(200, out.length - 8));
      out = out.slice();
      out[at] ^= 0xff;
      log.push({ kind, at });
    } else if (kind === 'flip_crc' && out.length > 32) {
      const at = 8 + rng.int(out.length - 16);
      out = out.slice();
      out[at] ^= 0x01;
      log.push({ kind, at });
    } else if (kind === 'truncate_tail' && out.length > 64) {
      const drop = 1 + rng.int(Math.min(64, out.length - 32));
      out = out.subarray(0, out.length - drop);
      log.push({ kind, drop });
    } else if (kind === 'cut_span' && out.length > 128) {
      const len = 1 + rng.int(48);
      const at = 8 + rng.int(out.length - len - 16);
      out = concat(out.subarray(0, at), out.subarray(at + len));
      log.push({ kind, at, removed: len });
    } else if (kind === 'utf8_cut' && out.length > 40) {
      // Remove one byte from inside a DECL name to split a multibyte char.
      const at = 8 + rng.int(out.length - 16);
      // Only flip if the byte looks like a UTF-8 lead byte (> 0x7f).  If not,
      // fall back to a single-byte deletion; CRC fails either way.
      out = concat(out.subarray(0, at), out.subarray(at + 1));
      log.push({ kind, at, removed: 1 });
    }
  }
  return { raw: out, log };
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// ---- corpus plan ----------------------------------------------------------
function corpusPlan() {
  const bands = [];
  for (let i = 0; i < 60; i++) {
    const single = i < 12;
    const big = i >= 54;
    bands.push({
      bandId: 'band-' + String(i).padStart(2, '0'),
      seed: 0x5eed0000 + i * 0x9e37 + 1,
      nameIdBase: 1000 + i * 100,
      instanceBase: 1 + i * 100000,
      layout: {
        records: big ? 4200 : single ? 36 : 420,
        names: big ? 160 : single ? 12 : 60,
        maxVersions: 2 + (i % 3),
        maxDepth: big ? 7 : 4,
        nestRate: 0.35 + (i % 5) * 0.04,
        closeRate: 0.42,
        staleCiteRate: 0.3,
        earlyDeclRate: 0.12,
        // Bands are lossless so a whole band replays to a balanced tape.
        // Byte-level damage and resync are exercised separately in
        // test/resync.js, where the reference decoder is the oracle.
        incidents: 0,
      },
    });
  }
  return bands;
}

function writeCorpus(rootDir) {
  const plan = corpusPlan();
  const bandsDir = path.join(rootDir, 'bands');
  fs.mkdirSync(bandsDir, { recursive: true });
  const manifests = [];
  for (const b of plan) {
    const layout = {
      ...b.layout, bandId: b.bandId, nameIdBase: b.nameIdBase, instanceBase: b.instanceBase,
    };
    const built = buildBand(b.seed, layout);
    const rawPath = path.join(bandsDir, b.bandId + '.band');
    const tapePath = path.join(bandsDir, b.bandId + '.tape');
    fs.writeFileSync(rawPath, built.raw);
    fs.writeFileSync(tapePath, built.tape.map((t) => JSON.stringify(t)).join('\n') + '\n');
    built.manifest.rawPath = path.relative(rootDir, rawPath);
    built.manifest.tapePath = path.relative(rootDir, tapePath);
    manifests.push(built.manifest);
  }
  const index = {
    generated: 'deterministic',
    bands: manifests,
    totals: {
      bands: manifests.length,
      rawBytes: manifests.reduce((s, m) => s + m.rawBytes, 0),
      tapeRecords: manifests.reduce((s, m) => s + m.tapeRecords, 0),
      decls: manifests.reduce((s, m) => s + m.decls.length, 0),
      damage: manifests.reduce((s, m) => s + m.damage.length, 0),
    },
  };
  fs.writeFileSync(path.join(rootDir, 'manifest.json'), JSON.stringify(index, null, 1));
  return index;
}

module.exports = { buildBand, corpusPlan, writeCorpus, Rng, makeNames, metaFor };

if (require.main === module) {
  const root = process.argv[2] || path.join(__dirname, '..', 'corpus');
  const idx = writeCorpus(root);
  console.log('corpus written:', JSON.stringify(idx.totals));
}
