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

const { T_OPEN, T_CLOSE, T_DECL, ROOT_ID } = require('./format');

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
