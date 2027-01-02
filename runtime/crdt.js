// Verified immutable CRDTs (Semilattices) and algebraic law checker for `std/crdt`.
// Every CRDT merge operation satisfies Idempotence, Commutativity, and Associativity unconditionally.
import { None, noCtx, trap } from "./core.js";
import { BsMap, BsSet } from "./collections.js";

const Some = (x) => ({ tag: 1, _0: x });
const Ok = (x) => ({ tag: 0, _0: x });
const Err = (e) => ({ tag: 1, _0: String(e) });
const now = (d) => (typeof d === "function" ? d() : d);
const shower = (show, nested = show) => ({ show, nested });

function toBigInt(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^-?\d+$/.test(v)) return BigInt(v);
  return 0n;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalKey(v) {
  if (v === null) return "N";
  if (v === undefined) return "U";
  const t = typeof v;
  if (t === "boolean") return v ? "B1" : "B0";
  if (t === "number") return Number.isNaN(v) ? "DNaN" : Object.is(v, -0) ? "D-0" : `D${v}`;
  if (t === "bigint") return `I${v.toString()}`;
  if (t === "string") return `S${v.length}:${v}`;
  if (v instanceof Uint8Array) {
    let hex = "";
    for (let i = 0; i < v.length; i++) hex += v[i].toString(16).padStart(2, "0");
    return `Y${v.length}:${hex}`;
  }
  if (Array.isArray(v)) {
    return `A${v.length}[${v.map(canonicalKey).join(",")}]`;
  }
  if (v instanceof BsMap) {
    const items = [...v.entries.entries()].sort((a, b) => cmpStr(a[0], b[0]));
    return `M${items.length}{${items.map(([k, [, val]]) => `${k.length}:${k}=${canonicalKey(val)}`).join(",")}}`;
  }
  if (v instanceof BsSet) {
    const items = [...v.entries.keys()].sort(cmpStr);
    return `T${items.length}{${items.map((k) => `${k.length}:${k}`).join(",")}}`;
  }
  if (v.__crdt) {
    return `C${v.__crdt}:${crdtCanonicalKey(v)}`;
  }
  const keys = Object.keys(v).sort(cmpStr);
  return `O${keys.length}{${keys.map((k) => `${k.length}:${k}=${canonicalKey(v[k])}`).join(",")}}`;
}

export function crdtCanonicalKey(c) {
  if (!c || !c.__crdt) return canonicalKey(c);
  switch (c.__crdt) {
    case "GCounter": {
      const ks = [...c.counts.keys()].sort(cmpStr);
      return ks.map((k) => `${k.length}:${k}=${c.counts.get(k).toString()}`).join(";");
    }
    case "PnCounter":
      return `P(${crdtCanonicalKey(c.pos)})N(${crdtCanonicalKey(c.neg)})`;
    case "LwwRegister":
      return `${c.ts.toString()}|${c.replica.length}:${c.replica}|${canonicalKey(c.value)}`;
    case "LwwMap": {
      const ks = [...c.entries.keys()].sort(cmpStr);
      return ks.map((k) => {
        const e = c.entries.get(k);
        return `${k.length}:${k}=(${e.ts.toString()},${e.replica.length}:${e.replica},${e.deleted ? 1 : 0},${e.deleted ? "" : canonicalKey(e.value)})`;
      }).join(";");
    }
    case "OrSet": {
      const eks = [...c.entries.keys()].sort(cmpStr);
      const ePart = eks.map((k) => {
        const ds = [...c.entries.get(k)].sort(cmpStr);
        return `${k.length}:${k}[${ds.map((d) => `${d.length}:${d}`).join(",")}]`;
      }).join(";");
      const tPart = [...c.tombstones].sort(cmpStr).map((d) => `${d.length}:${d}`).join(",");
      const cks = [...c.clocks.keys()].sort(cmpStr);
      const cPart = cks.map((k) => `${k.length}:${k}=${c.clocks.get(k).toString()}`).join(",");
      return `E(${ePart})T(${tPart})C(${cPart})`;
    }
    case "RgaText": {
      const nks = [...c.nodes.keys()].sort(cmpStr);
      const nPart = nks.map((k) => {
        const nd = c.nodes.get(k);
        return `${k.length}:${k}=(${nd.ts.toString()},${nd.replica.length}:${nd.replica},${nd.after.length}:${nd.after},${nd.ch.length}:${nd.ch})`;
      }).join(";");
      const tPart = [...c.tombstones].sort(cmpStr).map((d) => `${d.length}:${d}`).join(",");
      return `N(${nPart})T(${tPart})L(${c.lamport.toString()})`;
    }
    default:
      return canonicalKey(c);
  }
}

// ============================================================================
// 1. GCounter (Grow-Only Counter)
// ============================================================================

function makeGCounter(countsMap) {
  const clean = new Map();
  for (const [k, v] of countsMap) {
    const bv = toBigInt(v);
    if (bv > 0n) clean.set(String(k), bv);
  }
  return Object.freeze({ __crdt: "GCounter", counts: clean });
}

export function GCounter_new() {
  return makeGCounter(new Map());
}

export function GCounter_inc(c, replica, delta = 1n) {
  const d = toBigInt(delta);
  if (d <= 0n) return c;
  const rep = String(replica);
  const next = new Map(c.counts);
  next.set(rep, (next.get(rep) ?? 0n) + d);
  return makeGCounter(next);
}

export function GCounter_value(c) {
  let total = 0n;
  for (const v of c.counts.values()) total += v;
  return total;
}

export function GCounter_merge(a, b) {
  const out = new Map(a.counts);
  for (const [k, v] of b.counts) {
    const prev = out.get(k) ?? 0n;
    if (v > prev) out.set(k, v);
  }
  return makeGCounter(out);
}

export function GCounter_to_json(c) {
  const obj = {};
  for (const k of [...c.counts.keys()].sort(cmpStr)) {
    obj[k] = c.counts.get(k).toString();
  }
  return JSON.stringify(obj);
}

export function GCounter_from_json(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Err("expected JSON object for GCounter");
    }
    const m = new Map();
    for (const [k, v] of Object.entries(parsed)) {
      const bv = toBigInt(v);
      if (bv < 0n) return Err(`negative GCounter count for "${k}"`);
      if (bv > 0n) m.set(k, bv);
    }
    return Ok(makeGCounter(m));
  } catch (e) {
    return Err(e?.message ?? "invalid GCounter JSON");
  }
}

export const eqGCounter = {
  eq(a, b) {
    if (a === b) return true;
    if (!a || !b || a.counts.size !== b.counts.size) return false;
    for (const [k, v] of a.counts) {
      if (b.counts.get(k) !== v) return false;
    }
    return true;
  },
};

export const showGCounter = shower((c) => {
  const parts = [...c.counts.keys()].sort(cmpStr).map((k) => `${k}:${c.counts.get(k).toString()}`);
  return `GCounter(${GCounter_value(c).toString()} {${parts.join(", ")}})`;
});

// ============================================================================
// 2. PnCounter (Positive-Negative Counter)
// ============================================================================

function makePnCounter(pos, neg) {
  return Object.freeze({ __crdt: "PnCounter", pos, neg });
}

export function PnCounter_new() {
  return makePnCounter(GCounter_new(), GCounter_new());
}

export function PnCounter_inc(c, replica, delta = 1n) {
  return makePnCounter(GCounter_inc(c.pos, replica, delta), c.neg);
}

export function PnCounter_dec(c, replica, delta = 1n) {
  return makePnCounter(c.pos, GCounter_inc(c.neg, replica, delta));
}

export function PnCounter_value(c) {
  return GCounter_value(c.pos) - GCounter_value(c.neg);
}

export function PnCounter_merge(a, b) {
  return makePnCounter(GCounter_merge(a.pos, b.pos), GCounter_merge(a.neg, b.neg));
}

export function PnCounter_to_json(c) {
  const pos = {};
  for (const k of [...c.pos.counts.keys()].sort(cmpStr)) pos[k] = c.pos.counts.get(k).toString();
  const neg = {};
  for (const k of [...c.neg.counts.keys()].sort(cmpStr)) neg[k] = c.neg.counts.get(k).toString();
  return JSON.stringify({ pos, neg });
}

export function PnCounter_from_json(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || !parsed.pos || !parsed.neg) {
      return Err("expected { pos, neg } JSON object for PnCounter");
    }
    const pr = GCounter_from_json(JSON.stringify(parsed.pos));
    if (pr.tag === 1) return pr;
    const nr = GCounter_from_json(JSON.stringify(parsed.neg));
    if (nr.tag === 1) return nr;
    return Ok(makePnCounter(pr._0, nr._0));
  } catch (e) {
    return Err(e?.message ?? "invalid PnCounter JSON");
  }
}

export const eqPnCounter = {
  eq(a, b) {
    if (a === b) return true;
    return Boolean(a && b && eqGCounter.eq(a.pos, b.pos) && eqGCounter.eq(a.neg, b.neg));
  },
};

export const showPnCounter = shower((c) => `PnCounter(${PnCounter_value(c).toString()})`);

// ============================================================================
// 3. LwwRegister<T> (Last-Write-Wins Register with Total-Order Tie-Break)
// ============================================================================

function makeLwwReg(value, ts, replica) {
  return Object.freeze({ __crdt: "LwwRegister", value, ts: toBigInt(ts), replica: String(replica) });
}

function lwwEntryWins(a, b) {
  if (a.ts !== b.ts) return a.ts > b.ts;
  if (a.replica !== b.replica) return a.replica > b.replica;
  if ((a.deleted ? 1 : 0) !== (b.deleted ? 1 : 0)) return Boolean(a.deleted);
  if (a.deleted && b.deleted) return true;
  return cmpStr(canonicalKey(a.value), canonicalKey(b.value)) >= 0;
}

export function LwwRegister_new(value, timestamp, replica) {
  return makeLwwReg(value, timestamp, replica);
}

export function LwwRegister_set(reg, value, timestamp, replica) {
  return LwwRegister_merge(reg, makeLwwReg(value, timestamp, replica));
}

export function LwwRegister_get(reg) {
  return reg.value;
}

export function LwwRegister_timestamp(reg) {
  return reg.ts;
}

export function LwwRegister_replica(reg) {
  return reg.replica;
}

export function LwwRegister_merge(a, b) {
  return lwwEntryWins(a, b) ? a : b;
}

export function eqLwwRegister(dEq) {
  return {
    eq(a, b) {
      if (a === b) return true;
      if (!a || !b) return false;
      if (a.ts !== b.ts || a.replica !== b.replica) return false;
      const eq = dEq ? now(dEq) : null;
      return eq ? eq.eq(a.value, b.value) : canonicalKey(a.value) === canonicalKey(b.value);
    },
  };
}

export function showLwwRegister(dShow) {
  return shower((r) => {
    const sd = dShow ? now(dShow) : null;
    const sv = sd ? (sd.nested ? sd.nested(r.value) : sd.show(r.value)) : String(r.value);
    return `LwwRegister(${sv} @${r.ts.toString()}:${r.replica})`;
  });
}

// ============================================================================
// 4. LwwMap<V> (Last-Write-Wins Map with Tombstones)
// ============================================================================

function makeLwwMap(entries) {
  return Object.freeze({ __crdt: "LwwMap", entries });
}

export function LwwMap_new() {
  return makeLwwMap(new Map());
}

export function LwwMap_set(m, key, value, timestamp, replica) {
  const k = String(key);
  const cand = Object.freeze({ ts: toBigInt(timestamp), replica: String(replica), deleted: false, value });
  const prev = m.entries.get(k);
  if (prev && !lwwEntryWins(cand, prev)) return m;
  const next = new Map(m.entries);
  next.set(k, cand);
  return makeLwwMap(next);
}

export function LwwMap_remove(m, key, timestamp, replica) {
  const k = String(key);
  const cand = Object.freeze({ ts: toBigInt(timestamp), replica: String(replica), deleted: true, value: undefined });
  const prev = m.entries.get(k);
  if (prev && !lwwEntryWins(cand, prev)) return m;
  const next = new Map(m.entries);
  next.set(k, cand);
  return makeLwwMap(next);
}

export function LwwMap_get(m, key) {
  const e = m.entries.get(String(key));
  if (!e || e.deleted) return None;
  return Some(e.value);
}

export function LwwMap_has(m, key) {
  const e = m.entries.get(String(key));
  return Boolean(e && !e.deleted);
}

export function LwwMap_keys(m) {
  const out = [];
  for (const [k, e] of m.entries) {
    if (!e.deleted) out.push(k);
  }
  out.sort(cmpStr);
  return out;
}

export function LwwMap_len(m) {
  let n = 0;
  for (const e of m.entries.values()) {
    if (!e.deleted) n++;
  }
  return n;
}

export function LwwMap_merge(a, b) {
  const next = new Map(a.entries);
  for (const [k, bv] of b.entries) {
    const av = next.get(k);
    if (!av || lwwEntryWins(bv, av)) {
      next.set(k, bv);
    }
  }
  return makeLwwMap(next);
}

export function eqLwwMap(dEq) {
  return {
    eq(a, b) {
      if (a === b) return true;
      if (!a || !b || a.entries.size !== b.entries.size) return false;
      const eq = dEq ? now(dEq) : null;
      for (const [k, ae] of a.entries) {
        const be = b.entries.get(k);
        if (!be) return false;
        if (ae.ts !== be.ts || ae.replica !== be.replica || ae.deleted !== be.deleted) return false;
        if (!ae.deleted) {
          const same = eq ? eq.eq(ae.value, be.value) : canonicalKey(ae.value) === canonicalKey(be.value);
          if (!same) return false;
        }
      }
      return true;
    },
  };
}

export function showLwwMap(dShow) {
  return shower((m) => {
    const sd = dShow ? now(dShow) : null;
    const ks = LwwMap_keys(m);
    const parts = ks.map((k) => {
      const e = m.entries.get(k);
      const sv = sd ? (sd.nested ? sd.nested(e.value) : sd.show(e.value)) : String(e.value);
      return `${JSON.stringify(k)}: ${sv}`;
    });
    return `LwwMap({${parts.join(", ")}})`;
  });
}

// ============================================================================
// 5. OrSet (Add-Wins Observed-Remove Set)
// ============================================================================

function formatDot(replica, seq) {
  const r = String(replica);
  return `${r.length}:${r}:${seq.toString()}`;
}

function makeOrSet(entries, tombstones, clocks) {
  return Object.freeze({ __crdt: "OrSet", entries, tombstones, clocks });
}

export function OrSet_new() {
  return makeOrSet(new Map(), new Set(), new Map());
}

export function OrSet_add(s, elem, replica) {
  const el = String(elem);
  const rep = String(replica);
  const seq = (s.clocks.get(rep) ?? 0n) + 1n;
  const dot = formatDot(rep, seq);
  const nextClocks = new Map(s.clocks);
  nextClocks.set(rep, seq);
  const nextEntries = new Map(s.entries);
  const dots = new Set(nextEntries.get(el) ?? []);
  dots.add(dot);
  nextEntries.set(el, dots);
  return makeOrSet(nextEntries, new Set(s.tombstones), nextClocks);
}

export function OrSet_remove(s, elem) {
  const el = String(elem);
  const existing = s.entries.get(el);
  if (!existing || existing.size === 0) return s;
  const nextEntries = new Map(s.entries);
  nextEntries.delete(el);
  const nextTombs = new Set(s.tombstones);
  for (const d of existing) nextTombs.add(d);
  return makeOrSet(nextEntries, nextTombs, new Map(s.clocks));
}

export function OrSet_has(s, elem) {
  const dots = s.entries.get(String(elem));
  return Boolean(dots && dots.size > 0);
}

export function OrSet_values(s) {
  const out = [];
  for (const [k, dots] of s.entries) {
    if (dots.size > 0) out.push(k);
  }
  out.sort(cmpStr);
  return out;
}

export function OrSet_len(s) {
  return OrSet_values(s).length;
}

export function OrSet_merge(a, b) {
  const nextTombs = new Set(a.tombstones);
  for (const d of b.tombstones) nextTombs.add(d);

  const nextClocks = new Map(a.clocks);
  for (const [r, seq] of b.clocks) {
    const prev = nextClocks.get(r) ?? 0n;
    if (seq > prev) nextClocks.set(r, seq);
  }

  const nextEntries = new Map();
  const keys = new Set([...a.entries.keys(), ...b.entries.keys()]);
  for (const k of keys) {
    const mergedDots = new Set();
    const ad = a.entries.get(k);
    if (ad) {
      for (const d of ad) {
        if (!nextTombs.has(d)) mergedDots.add(d);
      }
    }
    const bd = b.entries.get(k);
    if (bd) {
      for (const d of bd) {
        if (!nextTombs.has(d)) mergedDots.add(d);
      }
    }
    if (mergedDots.size > 0) nextEntries.set(k, mergedDots);
  }
  return makeOrSet(nextEntries, nextTombs, nextClocks);
}

export function OrSet_to_json(s) {
  const entries = {};
  for (const k of [...s.entries.keys()].sort(cmpStr)) {
    entries[k] = [...s.entries.get(k)].sort(cmpStr);
  }
  const clocks = {};
  for (const r of [...s.clocks.keys()].sort(cmpStr)) {
    clocks[r] = s.clocks.get(r).toString();
  }
  return JSON.stringify({
    entries,
    tombstones: [...s.tombstones].sort(cmpStr),
    clocks,
  });
}

export function OrSet_from_json(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || !parsed.entries || !Array.isArray(parsed.tombstones)) {
      return Err("expected { entries, tombstones, clocks } JSON object for OrSet");
    }
    const tombs = new Set(parsed.tombstones.map(String));
    const entries = new Map();
    for (const [k, list] of Object.entries(parsed.entries)) {
      if (!Array.isArray(list)) return Err(`invalid OrSet dot list for "${k}"`);
      const ds = new Set();
      for (const d of list) {
        const sd = String(d);
        if (!tombs.has(sd)) ds.add(sd);
      }
      if (ds.size > 0) entries.set(k, ds);
    }
    const clocks = new Map();
    if (parsed.clocks && typeof parsed.clocks === "object") {
      for (const [r, v] of Object.entries(parsed.clocks)) {
        const bv = toBigInt(v);
        if (bv > 0n) clocks.set(r, bv);
      }
    }
    return Ok(makeOrSet(entries, tombs, clocks));
  } catch (e) {
    return Err(e?.message ?? "invalid OrSet JSON");
  }
}

export const eqOrSet = {
  eq(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.entries.size !== b.entries.size || a.tombstones.size !== b.tombstones.size || a.clocks.size !== b.clocks.size) {
      return false;
    }
    for (const d of a.tombstones) if (!b.tombstones.has(d)) return false;
    for (const [r, seq] of a.clocks) if (b.clocks.get(r) !== seq) return false;
    for (const [k, ad] of a.entries) {
      const bd = b.entries.get(k);
      if (!bd || ad.size !== bd.size) return false;
      for (const d of ad) if (!bd.has(d)) return false;
    }
    return true;
  },
};

export const showOrSet = shower((s) => `OrSet([${OrSet_values(s).map((v) => JSON.stringify(v)).join(", ")}])`);

// ============================================================================
// 6. RgaText (Replicated Growable Array — Collaborative Text CRDT)
// ============================================================================

function formatRgaId(ts, replica) {
  const r = String(replica);
  return `${ts.toString()}@${r.length}:${r}`;
}

function rgaNodeCanonical(nd) {
  return `${nd.ts.toString()}|${nd.replica.length}:${nd.replica}|${nd.after.length}:${nd.after}|${nd.ch.length}:${nd.ch}`;
}

function cmpRgaSiblingDesc(a, b) {
  if (a.ts !== b.ts) return a.ts > b.ts ? -1 : 1;
  if (a.replica !== b.replica) return a.replica > b.replica ? -1 : 1;
  return cmpStr(b.id, a.id);
}

function makeRgaText(nodes, tombstones, lamport) {
  return Object.freeze({ __crdt: "RgaText", nodes, tombstones, lamport: toBigInt(lamport) });
}

function rgaLinearize(r) {
  if (r.nodes.size === 0) return [];
  const children = new Map();
  for (const nd of r.nodes.values()) {
    const parent = nd.after !== "" && r.nodes.has(nd.after) ? nd.after : "";
    let list = children.get(parent);
    if (!list) {
      list = [];
      children.set(parent, list);
    }
    list.push(nd);
  }
  for (const list of children.values()) {
    if (list.length > 1) list.sort(cmpRgaSiblingDesc);
  }

  const ordered = [];
  const visited = new Set();
  const stack = [];
  const roots = children.get("") ?? [];
  for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);

  while (stack.length > 0) {
    const nd = stack.pop();
    if (visited.has(nd.id)) continue;
    visited.add(nd.id);
    ordered.push(nd);
    const kids = children.get(nd.id);
    if (kids && kids.length > 0) {
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }

  // Fallback for any disconnected cycle in deserialized/corrupted payloads.
  if (visited.size < r.nodes.size) {
    const rest = [];
    for (const nd of r.nodes.values()) {
      if (!visited.has(nd.id)) rest.push(nd);
    }
    rest.sort(cmpRgaSiblingDesc);
    for (const nd of rest) ordered.push(nd);
  }

  return ordered;
}

function rgaVisibleNodes(r) {
  const all = rgaLinearize(r);
  const out = [];
  for (let i = 0; i < all.length; i++) {
    if (!r.tombstones.has(all[i].id)) out.push(all[i]);
  }
  return out;
}

export function RgaText_new() {
  return makeRgaText(new Map(), new Set(), 0n);
}

export function RgaText_insert(r, index, text, replica) {
  const chars = Array.from(String(text));
  if (chars.length === 0) return r;
  const rep = String(replica);
  const visible = rgaVisibleNodes(r);
  const rawIdx = Math.trunc(Number(index) || 0);
  const pos = Math.max(0, Math.min(visible.length, rawIdx));
  let after = pos === 0 ? "" : visible[pos - 1].id;

  const nextNodes = new Map(r.nodes);
  let clock = r.lamport;
  for (let i = 0; i < chars.length; i++) {
    clock += 1n;
    const id = formatRgaId(clock, rep);
    nextNodes.set(id, Object.freeze({ id, ts: clock, replica: rep, after, ch: chars[i] }));
    after = id;
  }
  return makeRgaText(nextNodes, new Set(r.tombstones), clock);
}

export function RgaText_delete(r, index, count = 1) {
  const n = Math.trunc(Number(count) || 0);
  if (n <= 0) return r;
  const visible = rgaVisibleNodes(r);
  const start = Math.max(0, Math.min(visible.length, Math.trunc(Number(index) || 0)));
  const end = Math.min(visible.length, start + n);
  if (start >= end) return r;
  const nextTombs = new Set(r.tombstones);
  for (let i = start; i < end; i++) {
    nextTombs.add(visible[i].id);
  }
  return makeRgaText(new Map(r.nodes), nextTombs, r.lamport);
}

export function RgaText_text(r) {
  const visible = rgaVisibleNodes(r);
  let out = "";
  for (let i = 0; i < visible.length; i++) out += visible[i].ch;
  return out;
}

export function RgaText_len(r) {
  return rgaVisibleNodes(r).length;
}

export function RgaText_merge(a, b) {
  const nextNodes = new Map(a.nodes);
  for (const [id, bnd] of b.nodes) {
    const and = nextNodes.get(id);
    if (!and || cmpStr(rgaNodeCanonical(bnd), rgaNodeCanonical(and)) > 0) {
      nextNodes.set(id, bnd);
    }
  }
  const nextTombs = new Set(a.tombstones);
  for (const d of b.tombstones) nextTombs.add(d);
  const lamport = a.lamport >= b.lamport ? a.lamport : b.lamport;
  return makeRgaText(nextNodes, nextTombs, lamport);
}

export function RgaText_to_json(r) {
  const nodes = [];
  for (const k of [...r.nodes.keys()].sort(cmpStr)) {
    const nd = r.nodes.get(k);
    nodes.push({ id: nd.id, ts: nd.ts.toString(), replica: nd.replica, after: nd.after, ch: nd.ch });
  }
  return JSON.stringify({
    lamport: r.lamport.toString(),
    nodes,
    tombstones: [...r.tombstones].sort(cmpStr),
  });
}

export function RgaText_from_json(raw) {
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.tombstones)) {
      return Err("expected { lamport, nodes, tombstones } JSON object for RgaText");
    }
    const nodes = new Map();
    let maxTs = toBigInt(parsed.lamport ?? 0n);
    for (const item of parsed.nodes) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || typeof item.ch !== "string") {
        return Err("invalid node entry in RgaText JSON");
      }
      const ts = toBigInt(item.ts);
      if (ts > maxTs) maxTs = ts;
      const nd = Object.freeze({
        id: item.id,
        ts,
        replica: String(item.replica ?? ""),
        after: String(item.after ?? ""),
        ch: item.ch,
      });
      nodes.set(nd.id, nd);
    }
    const tombs = new Set(parsed.tombstones.map(String));
    return Ok(makeRgaText(nodes, tombs, maxTs));
  } catch (e) {
    return Err(e?.message ?? "invalid RgaText JSON");
  }
}

export const eqRgaText = {
  eq(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    if (a.lamport !== b.lamport || a.nodes.size !== b.nodes.size || a.tombstones.size !== b.tombstones.size) {
      return false;
    }
    for (const d of a.tombstones) if (!b.tombstones.has(d)) return false;
    for (const [id, and] of a.nodes) {
      const bnd = b.nodes.get(id);
      if (!bnd || and.ts !== bnd.ts || and.replica !== bnd.replica || and.after !== bnd.after || and.ch !== bnd.ch) {
        return false;
      }
    }
    return true;
  },
};

export const showRgaText = shower((r) => `RgaText(${JSON.stringify(RgaText_text(r))})`);

// ============================================================================
// 7. Semilattice Algebraic Law Verifier (Idempotence, Commutativity, Associativity)
// ============================================================================

export function Crdt_verify_semilattice(dEq, dShow, samples, merge) {
  const eqDict = dEq ? now(dEq) : null;
  const showDict = dShow ? now(dShow) : null;
  const eq = eqDict && typeof eqDict.eq === "function" ? (a, b) => eqDict.eq(a, b) : (a, b) => canonicalKey(a) === canonicalKey(b);
  const fmt = showDict && typeof showDict.show === "function" ? (x) => showDict.show(x) : (x) => String(x);
  const join = (a, b) => merge(noCtx, a, b);
  const xs = Array.isArray(samples) ? samples : [];
  const n = xs.length;
  let checked = 0;

  // 1. Idempotence: merge(a, a) == a
  for (let i = 0; i < n; i++) {
    checked++;
    const a = xs[i];
    const aa = join(a, a);
    if (!eq(aa, a)) {
      return {
        ok: false,
        cases_checked: checked,
        law: "idempotence",
        counterexample: Some(`a=${fmt(a)}; merge(a,a)=${fmt(aa)}`),
      };
    }
  }

  // 2. Commutativity: merge(a, b) == merge(b, a)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      checked++;
      const a = xs[i];
      const b = xs[j];
      const ab = join(a, b);
      const ba = join(b, a);
      if (!eq(ab, ba)) {
        return {
          ok: false,
          cases_checked: checked,
          law: "commutativity",
          counterexample: Some(`a=${fmt(a)}, b=${fmt(b)}; merge(a,b)=${fmt(ab)} != merge(b,a)=${fmt(ba)}`),
        };
      }
    }
  }

  // 3. Associativity: merge(merge(a, b), c) == merge(a, merge(b, c))
  if (n <= 16) {
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        for (let k = 0; k < n; k++) {
          checked++;
          const a = xs[i], b = xs[j], c = xs[k];
          const lhs = join(join(a, b), c);
          const rhs = join(a, join(b, c));
          if (!eq(lhs, rhs)) {
            return {
              ok: false,
              cases_checked: checked,
              law: "associativity",
              counterexample: Some(`a=${fmt(a)}, b=${fmt(b)}, c=${fmt(c)}; (a⊕b)⊕c=${fmt(lhs)} != a⊕(b⊕c)=${fmt(rhs)}`),
            };
          }
        }
      }
    }
  } else {
    // Deterministic stride sampling for large sample sets to avoid O(n^3) blowup.
    let s = 0x9e3779b9;
    const nextIdx = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), s | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) % n;
    };
    for (let m = 0; m < 4096; m++) {
      checked++;
      const a = xs[nextIdx()], b = xs[nextIdx()], c = xs[nextIdx()];
      const lhs = join(join(a, b), c);
      const rhs = join(a, join(b, c));
      if (!eq(lhs, rhs)) {
        return {
          ok: false,
          cases_checked: checked,
          law: "associativity",
          counterexample: Some(`a=${fmt(a)}, b=${fmt(b)}, c=${fmt(c)}; (a⊕b)⊕c=${fmt(lhs)} != a⊕(b⊕c)=${fmt(rhs)}`),
        };
      }
    }
  }

  return {
    ok: true,
    cases_checked: checked,
    law: "",
    counterexample: None,
  };
}

export function Crdt_assert_semilattice(dEq, dShow, samples, merge) {
  const rep = Crdt_verify_semilattice(dEq, dShow, samples, merge);
  if (!rep.ok) {
    const detail = rep.counterexample?.tag === 1 ? rep.counterexample._0 : "";
    trap("assert", `semilattice law "${rep.law}" violated: ${detail}`);
  }
}
