// Explicit-state BFS model checker (safety + Tarjan SCC liveness) and
// deterministic fault/crash simulation engine (DST) for `std/verify`.
import { None, noCtx, trap } from "./core.js";
import { BsMap, BsSet } from "./collections.js";
import { crdtCanonicalKey } from "./crdt.js";

const Some = (x) => ({ tag: 1, _0: x });
const now = (d) => (typeof d === "function" ? d() : d);

function unwrapOpt(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "object" && "tag" in v) return v.tag === 1 ? v._0 : undefined;
  return v;
}

function readVerifyEnvInt(name) {
  if (typeof process === "undefined" || !process?.env) return undefined;
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  if (!/^-?\d+$/.test(String(raw).trim())) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalStateKey(v) {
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
    return `A${v.length}[${v.map(canonicalStateKey).join(",")}]`;
  }
  if (v instanceof BsMap) {
    const items = [...v.entries.entries()].sort((a, b) => cmpStr(a[0], b[0]));
    return `M${items.length}{${items.map(([k, [, val]]) => `${k.length}:${k}=${canonicalStateKey(val)}`).join(",")}}`;
  }
  if (v instanceof BsSet) {
    const items = [...v.entries.keys()].sort(cmpStr);
    return `T${items.length}{${items.map((k) => `${k.length}:${k}`).join(",")}}`;
  }
  if (v.__crdt) {
    return `C${v.__crdt}:${crdtCanonicalKey(v)}`;
  }
  const keys = Object.keys(v).sort(cmpStr);
  return `O${keys.length}{${keys.map((k) => `${k.length}:${k}=${canonicalStateKey(v[k])}`).join(",")}}`;
}

function unpackPair(p) {
  if (Array.isArray(p)) return [String(p[0]), p[1]];
  return [String(p._0), p._1];
}

// ============================================================================
// 1. Explicit-State BFS Model Checker (Safety + Liveness / Tarjan SCC)
// ============================================================================

function exploreBfs(dShowS, dShowA, initial, actionsFn, stepFn, invariants, config = None, trackGraph = false) {
  const sdS = dShowS ? now(dShowS) : null;
  const sdA = dShowA ? now(dShowA) : null;
  const showS = sdS && typeof sdS.show === "function" ? (s) => sdS.show(s) : (s) => String(s);
  const showA = sdA && typeof sdA.show === "function" ? (a) => sdA.show(a) : (a) => String(a);
  const cfg = unwrapOpt(config) ?? {};
  const envMaxStates = readVerifyEnvInt("BLS_VERIFY_MAX_STATES");
  const envMaxDepth = readVerifyEnvInt("BLS_VERIFY_MAX_DEPTH");
  const maxStates = Math.max(1, Math.trunc(Number(envMaxStates ?? cfg?.max_states ?? 10000)));
  const maxDepth = Math.max(0, Math.trunc(Number(envMaxDepth ?? cfg?.max_depth ?? 32)));
  const invList = (Array.isArray(invariants) ? invariants : []).map(unpackPair);

  const visited = new Map(); // canonicalKey -> stateIdx
  const states = [];
  const depths = [];
  const parent = []; // stateIdx -> { prev: number, action: string } | null
  const edges = trackGraph ? [] : null;
  const truncated = trackGraph ? new Set() : null;
  const queue = [];

  let transitions = 0;
  let maxDepthReached = 0;
  let deadlock = false;

  const buildTrace = (idx) => {
    const rev = [];
    let cur = idx;
    while (cur !== null && cur !== undefined) {
      const p = parent[cur];
      if (!p) {
        rev.push(`init: ${showS(states[cur])}`);
        break;
      }
      rev.push(`${p.action} -> ${showS(states[cur])}`);
      cur = p.prev;
    }
    rev.reverse();
    return rev;
  };

  const checkInvariants = (s) => {
    for (const [name, fn] of invList) {
      if (!fn(noCtx, s)) return name;
    }
    return null;
  };

  const initList = Array.isArray(initial) ? initial : [];
  for (const s0 of initList) {
    const k = canonicalStateKey(s0);
    if (visited.has(k)) continue;
    if (states.length >= maxStates) break;
    const idx = states.length;
    visited.set(k, idx);
    states.push(s0);
    depths.push(0);
    parent.push(null);
    if (trackGraph) edges.push([]);
    const violated = checkInvariants(s0);
    if (violated !== null) {
      return {
        result: {
          ok: false,
          states_explored: states.length,
          transitions_explored: transitions,
          max_depth_reached: 0,
          violated_invariant: Some(violated),
          trace: buildTrace(idx),
          deadlock: false,
        },
        states,
        edges,
        truncated,
        buildTrace,
      };
    }
    queue.push(idx);
  }

  let head = 0;
  while (head < queue.length) {
    const curIdx = queue[head++];
    const curState = states[curIdx];
    const curDepth = depths[curIdx];
    if (curDepth > maxDepthReached) maxDepthReached = curDepth;
    if (curDepth >= maxDepth) {
      if (trackGraph) truncated.add(curIdx);
      continue;
    }

    const acts = actionsFn(noCtx, curState);
    if (!Array.isArray(acts) || acts.length === 0) {
      deadlock = true;
      continue;
    }

    for (const act of acts) {
      const nextState = stepFn(noCtx, curState, act);
      transitions++;
      const k = canonicalStateKey(nextState);
      let nextIdx = visited.get(k);
      if (nextIdx === undefined) {
        if (states.length >= maxStates) {
          if (trackGraph) truncated.add(curIdx);
          continue;
        }
        nextIdx = states.length;
        visited.set(k, nextIdx);
        states.push(nextState);
        depths.push(curDepth + 1);
        parent.push({ prev: curIdx, action: showA(act) });
        if (trackGraph) edges.push([]);
        if (curDepth + 1 > maxDepthReached) maxDepthReached = curDepth + 1;

        const violated = checkInvariants(nextState);
        if (violated !== null) {
          return {
            result: {
              ok: false,
              states_explored: states.length,
              transitions_explored: transitions,
              max_depth_reached: maxDepthReached,
              violated_invariant: Some(violated),
              trace: buildTrace(nextIdx),
              deadlock,
            },
            states,
            edges,
            truncated,
            buildTrace,
          };
        }
        queue.push(nextIdx);
      }
      if (trackGraph) {
        edges[curIdx].push({ action: showA(act), to: nextIdx });
      }
    }
  }

  return {
    result: {
      ok: true,
      states_explored: states.length,
      transitions_explored: transitions,
      max_depth_reached: maxDepthReached,
      violated_invariant: None,
      trace: [],
      deadlock,
    },
    states,
    edges,
    truncated,
    buildTrace,
  };
}

// Iterative Tarjan's SCC on the subgraph of states where `allowed[u]` is true.
function findBadCycleScc(n, edges, allowed) {
  const index = new Int32Array(n).fill(-1);
  const lowlink = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack = [];
  let curIndex = 0;

  for (let start = 0; start < n; start++) {
    if (!allowed[start] || index[start] !== -1) continue;

    // Explicit call stack: { u, ei }
    const callStack = [{ u: start, ei: 0 }];
    index[start] = lowlink[start] = curIndex++;
    stack.push(start);
    onStack[start] = 1;

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      const u = frame.u;
      const adj = edges[u];

      if (frame.ei < adj.length) {
        const w = adj[frame.ei++].to;
        if (!allowed[w]) continue;
        if (index[w] === -1) {
          index[w] = lowlink[w] = curIndex++;
          stack.push(w);
          onStack[w] = 1;
          callStack.push({ u: w, ei: 0 });
        } else if (onStack[w]) {
          if (index[w] < lowlink[u]) lowlink[u] = index[w];
        }
      } else {
        callStack.pop();
        if (callStack.length > 0) {
          const p = callStack[callStack.length - 1].u;
          if (lowlink[u] < lowlink[p]) lowlink[p] = lowlink[u];
        }
        if (lowlink[u] === index[u]) {
          const comp = [];
          while (true) {
            const w = stack.pop();
            onStack[w] = 0;
            comp.push(w);
            if (w === u) break;
          }
          if (comp.length > 1) return comp;
          const sole = comp[0];
          if (edges[sole].some((e) => e.to === sole)) return comp;
        }
      }
    }
  }
  return null;
}

function buildCycleSuffix(comp, edges, states, showS) {
  const inComp = new Set(comp);
  const start = comp[0];
  // BFS inside the SCC to find the shortest cycle back to `start`.
  const prev = new Map();
  const q = [];
  for (const e of edges[start]) {
    if (!inComp.has(e.to)) continue;
    if (e.to === start) {
      return [`[cycle] ${e.action} -> ${showS(states[start])}`];
    }
    if (!prev.has(e.to)) {
      prev.set(e.to, { from: start, action: e.action });
      q.push(e.to);
    }
  }
  let head = 0;
  let closing = null;
  while (head < q.length && !closing) {
    const u = q[head++];
    for (const e of edges[u]) {
      if (!inComp.has(e.to)) continue;
      if (e.to === start) {
        closing = { from: u, action: e.action };
        break;
      }
      if (!prev.has(e.to)) {
        prev.set(e.to, { from: u, action: e.action });
        q.push(e.to);
      }
    }
  }
  if (!closing) return [];
  const rev = [`[cycle] ${closing.action} -> ${showS(states[start])}`];
  let cur = closing.from;
  while (cur !== start) {
    const step = prev.get(cur);
    if (!step) break;
    rev.push(`[cycle] ${step.action} -> ${showS(states[cur])}`);
    cur = step.from;
  }
  rev.reverse();
  return rev;
}

export function ModelChecker_check(_dEqS, dShowS, dShowA, initial, actions, step, invariants, config = None) {
  return exploreBfs(dShowS, dShowA, initial, actions, step, invariants, config, false).result;
}

export function ModelChecker_check_liveness(_dEqS, dShowS, dShowA, initial, actions, step, invariants, eventually, config = None) {
  const sdS = dShowS ? now(dShowS) : null;
  const showS = sdS && typeof sdS.show === "function" ? (s) => sdS.show(s) : (s) => String(s);
  const explored = exploreBfs(dShowS, dShowA, initial, actions, step, invariants, config, true);
  if (!explored.result.ok) return explored.result;

  const { states, edges, truncated, buildTrace, result } = explored;
  const evList = (Array.isArray(eventually) ? eventually : []).map(unpackPair);
  const n = states.length;

  for (const [evName, evFn] of evList) {
    const bad = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (!evFn(noCtx, states[i])) bad[i] = 1;
    }

    // 1. Check reachable terminal (non-truncated) states where `eventually` does not hold.
    for (let i = 0; i < n; i++) {
      if (bad[i] && edges[i].length === 0 && !truncated.has(i)) {
        return {
          ...result,
          ok: false,
          violated_invariant: Some(`eventually: ${evName}`),
          trace: [...buildTrace(i), "[terminal state without satisfying liveness]"],
        };
      }
    }

    // 2. Check reachable cycles (livelocks) staying entirely inside !evFn(s).
    const badScc = findBadCycleScc(n, edges, bad);
    if (badScc) {
      const entry = badScc[0];
      const prefix = buildTrace(entry);
      const suffix = buildCycleSuffix(badScc, edges, states, showS);
      return {
        ...result,
        ok: false,
        violated_invariant: Some(`eventually: ${evName}`),
        trace: [...prefix, ...suffix],
      };
    }
  }

  return result;
}

export function ModelChecker_assert_safe(dEqS, dShowS, dShowA, initial, actions, step, invariants, config = None) {
  const res = ModelChecker_check(dEqS, dShowS, dShowA, initial, actions, step, invariants, config);
  if (!res.ok) {
    const name = res.violated_invariant?.tag === 1 ? res.violated_invariant._0 : "unknown";
    trap("assert", `ModelChecker invariant "${name}" violated after ${res.states_explored} states:\n  ${res.trace.join("\n  ")}`);
  }
}

export function ModelChecker_assert_live(dEqS, dShowS, dShowA, initial, actions, step, invariants, eventually, config = None) {
  const res = ModelChecker_check_liveness(dEqS, dShowS, dShowA, initial, actions, step, invariants, eventually, config);
  if (!res.ok) {
    const name = res.violated_invariant?.tag === 1 ? res.violated_invariant._0 : "unknown";
    trap("assert", `ModelChecker property "${name}" violated after ${res.states_explored} states:\n  ${res.trace.join("\n  ")}`);
  }
}

// ============================================================================
// 2. Deterministic Fault & Crash Simulation Engine (DST)
// ============================================================================

function mulberry32(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

function partitionPairKey(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa <= sb ? `${sa.length}:${sa}|${sb}` : `${sb.length}:${sb}|${sa}`;
}

function createSimWorld(seed, config = {}) {
  const nextU32 = mulberry32(seed);
  const dropRate = Math.max(0, Math.min(1, Number(config?.drop_rate ?? 0.15)));
  const duplicateRate = Math.max(0, Math.min(1, Number(config?.duplicate_rate ?? 0.15)));
  const reorderRate = Math.max(0, Math.min(1, Number(config?.reorder_rate ?? 0.25)));
  const maxLatencyMs = Math.max(1, Math.trunc(Number(config?.max_latency_ms ?? 500)));

  let clockMs = 0n;
  const queue = []; // SimMessage[]
  const partitions = new Set();
  const crashed = new Set();
  const trace = [];
  let seq = 0;

  const nextFloat = () => nextU32() / 0x100000000;
  const nextInt = (bound) => {
    const b = Math.trunc(Number(bound));
    if (!Number.isFinite(b) || b <= 0) return 0;
    return nextU32() % b;
  };
  const chance = (prob) => {
    const p = Number(prob);
    if (!Number.isFinite(p) || p <= 0) return false;
    if (p >= 1) return true;
    return nextFloat() < p;
  };

  return {
    trace,
    nowMs() {
      return clockMs;
    },
    advanceMs(delta) {
      const d = typeof delta === "bigint" ? delta : BigInt(Math.trunc(Number(delta) || 0));
      if (d > 0n) clockMs += d;
    },
    nextInt,
    chance,
    send(fromNode, toNode, kind, payload) {
      const from = String(fromNode);
      const to = String(toNode);
      const k = String(kind);
      const p = String(payload);
      if (crashed.has(from)) {
        trace.push(`[t=${clockMs}] drop-from-crashed ${from}->${to} ${k}`);
        return;
      }
      if (partitions.has(partitionPairKey(from, to))) {
        trace.push(`[t=${clockMs}] drop-partition ${from}->${to} ${k}`);
        return;
      }
      if (chance(dropRate)) {
        trace.push(`[t=${clockMs}] fault-drop ${from}->${to} ${k}`);
        return;
      }
      const latency = BigInt(1 + nextInt(maxLatencyMs));
      const msg = {
        from_node: from,
        to_node: to,
        kind: k,
        payload: p,
        deliver_at_ms: clockMs + latency,
        _seq: seq++,
      };
      queue.push(msg);
      if (chance(duplicateRate)) {
        const extraDelay = BigInt(1 + nextInt(maxLatencyMs));
        queue.push({
          ...msg,
          deliver_at_ms: clockMs + latency + extraDelay,
          _seq: seq++,
        });
        trace.push(`[t=${clockMs}] fault-duplicate ${from}->${to} ${k}`);
      }
    },
    deliverNext() {
      if (queue.length === 0) return None;
      queue.sort((a, b) => (a.deliver_at_ms < b.deliver_at_ms ? -1 : a.deliver_at_ms > b.deliver_at_ms ? 1 : a._seq - b._seq));
      let pickIdx = 0;
      if (queue.length > 1 && chance(reorderRate)) {
        pickIdx = nextInt(Math.min(queue.length, 4));
      }
      const [msg] = queue.splice(pickIdx, 1);
      if (msg.deliver_at_ms > clockMs) clockMs = msg.deliver_at_ms;
      if (crashed.has(msg.to_node)) {
        trace.push(`[t=${clockMs}] drop-to-crashed ${msg.from_node}->${msg.to_node} ${msg.kind}`);
        return None;
      }
      if (partitions.has(partitionPairKey(msg.from_node, msg.to_node))) {
        trace.push(`[t=${clockMs}] drop-partition-deliver ${msg.from_node}->${msg.to_node} ${msg.kind}`);
        return None;
      }
      trace.push(`[t=${clockMs}] deliver ${msg.from_node}->${msg.to_node} ${msg.kind}(${msg.payload})`);
      return Some({
        from_node: msg.from_node,
        to_node: msg.to_node,
        kind: msg.kind,
        payload: msg.payload,
        deliver_at_ms: msg.deliver_at_ms,
      });
    },
    pendingCount() {
      return queue.length;
    },
    partition(a, b) {
      partitions.add(partitionPairKey(a, b));
      trace.push(`[t=${clockMs}] partition ${String(a)}<->${String(b)}`);
    },
    heal(a, b) {
      partitions.delete(partitionPairKey(a, b));
      trace.push(`[t=${clockMs}] heal ${String(a)}<->${String(b)}`);
    },
    isPartitioned(a, b) {
      return partitions.has(partitionPairKey(a, b));
    },
    crash(node) {
      crashed.add(String(node));
      trace.push(`[t=${clockMs}] crash ${String(node)}`);
    },
    restart(node) {
      crashed.delete(String(node));
      trace.push(`[t=${clockMs}] restart ${String(node)}`);
    },
    isCrashed(node) {
      return crashed.has(String(node));
    },
    logEvent(msg) {
      trace.push(`[t=${clockMs}] ${String(msg)}`);
    },
  };
}

export const SimWorld_now_ms = (w) => w.nowMs();
export const SimWorld_advance_ms = (w, delta) => w.advanceMs(delta);
export const SimWorld_next_int = (w, bound) => w.nextInt(bound);
export const SimWorld_chance = (w, prob) => w.chance(prob);
export const SimWorld_send = (w, from, to, kind, payload) => w.send(from, to, kind, payload);
export const SimWorld_deliver_next = (w) => w.deliverNext();
export const SimWorld_pending_count = (w) => w.pendingCount();
export const SimWorld_partition = (w, a, b) => w.partition(a, b);
export const SimWorld_heal = (w, a, b) => w.heal(a, b);
export const SimWorld_is_partitioned = (w, a, b) => w.isPartitioned(a, b);
export const SimWorld_crash = (w, node) => w.crash(node);
export const SimWorld_restart = (w, node) => w.restart(node);
export const SimWorld_is_crashed = (w, node) => w.isCrashed(node);
export const SimWorld_log_event = (w, msg) => w.logEvent(msg);

export function Sim_run(dShowS, initFn, stepFn, invariants, config = None) {
  const sdS = dShowS ? now(dShowS) : null;
  const showS = sdS && typeof sdS.show === "function" ? (s) => sdS.show(s) : (s) => String(s);
  const cfg = unwrapOpt(config) ?? {};
  const envSeed = readVerifyEnvInt("BLS_VERIFY_SEED");
  const envRuns = readVerifyEnvInt("BLS_VERIFY_RUNS");
  const baseSeed = Math.trunc(Number(envSeed ?? cfg?.seed ?? 1));
  const runs = Math.max(1, Math.trunc(Number(envRuns ?? cfg?.runs ?? 25)));
  const maxSteps = Math.max(1, Math.trunc(Number(cfg?.max_steps ?? 64)));
  const invList = (Array.isArray(invariants) ? invariants : []).map(unpackPair);

  let totalSteps = 0;
  for (let r = 0; r < runs; r++) {
    const seed = (baseSeed + r) | 0;
    const world = createSimWorld(seed, cfg);
    let state = initFn(noCtx, world);

    for (const [name, fn] of invList) {
      if (!fn(noCtx, world, state)) {
        return {
          ok: false,
          runs_completed: r,
          failed_seed: Some(seed),
          steps_executed: totalSteps,
          violated_invariant: Some(name),
          trace: [...world.trace, `[seed=${seed} init] state=${showS(state)}`],
        };
      }
    }

    for (let st = 0; st < maxSteps; st++) {
      state = stepFn(noCtx, world, state);
      totalSteps++;
      for (const [name, fn] of invList) {
        if (!fn(noCtx, world, state)) {
          return {
            ok: false,
            runs_completed: r,
            failed_seed: Some(seed),
            steps_executed: totalSteps,
            violated_invariant: Some(name),
            trace: [...world.trace, `[seed=${seed} step=${st + 1}] state=${showS(state)}`],
          };
        }
      }
    }
  }

  return {
    ok: true,
    runs_completed: runs,
    failed_seed: None,
    steps_executed: totalSteps,
    violated_invariant: None,
    trace: [],
  };
}

export function Sim_assert_holds(dShowS, initFn, stepFn, invariants, config = None) {
  const rep = Sim_run(dShowS, initFn, stepFn, invariants, config);
  if (!rep.ok) {
    const name = rep.violated_invariant?.tag === 1 ? rep.violated_invariant._0 : "unknown";
    const seed = rep.failed_seed?.tag === 1 ? rep.failed_seed._0 : 0;
    trap("assert", `Sim invariant "${name}" violated on seed ${seed} (replay: bls verify --seed ${seed}):\n  ${rep.trace.join("\n  ")}`);
  }
}

export async function Sim_run_async(ctx, dShowS, initFn, stepFn, invariants, config = None) {
  const sdS = dShowS ? now(dShowS) : null;
  const showS = sdS && typeof sdS.show === "function" ? (s) => sdS.show(s) : (s) => String(s);
  const cfg = unwrapOpt(config) ?? {};
  const envSeed = readVerifyEnvInt("BLS_VERIFY_SEED");
  const envRuns = readVerifyEnvInt("BLS_VERIFY_RUNS");
  const baseSeed = Math.trunc(Number(envSeed ?? cfg?.seed ?? 1));
  const runs = Math.max(1, Math.trunc(Number(envRuns ?? cfg?.runs ?? 25)));
  const maxSteps = Math.max(1, Math.trunc(Number(cfg?.max_steps ?? 64)));
  const invList = (Array.isArray(invariants) ? invariants : []).map(unpackPair);

  let totalSteps = 0;
  for (let r = 0; r < runs; r++) {
    const seed = (baseSeed + r) | 0;
    const world = createSimWorld(seed, cfg);
    let state = await initFn(ctx, world);

    for (const [name, fn] of invList) {
      if (!(await fn(ctx, world, state))) {
        return {
          ok: false,
          runs_completed: r,
          failed_seed: Some(seed),
          steps_executed: totalSteps,
          violated_invariant: Some(name),
          trace: [...world.trace, `[seed=${seed} init] state=${showS(state)}`],
        };
      }
    }

    for (let st = 0; st < maxSteps; st++) {
      state = await stepFn(ctx, world, state);
      totalSteps++;
      for (const [name, fn] of invList) {
        if (!(await fn(ctx, world, state))) {
          return {
            ok: false,
            runs_completed: r,
            failed_seed: Some(seed),
            steps_executed: totalSteps,
            violated_invariant: Some(name),
            trace: [...world.trace, `[seed=${seed} step=${st + 1}] state=${showS(state)}`],
          };
        }
      }
    }
  }

  return {
    ok: true,
    runs_completed: runs,
    failed_seed: None,
    steps_executed: totalSteps,
    violated_invariant: None,
    trace: [],
  };
}

export async function Sim_assert_holds_async(ctx, dShowS, initFn, stepFn, invariants, config = None) {
  const rep = await Sim_run_async(ctx, dShowS, initFn, stepFn, invariants, config);
  if (!rep.ok) {
    const name = rep.violated_invariant?.tag === 1 ? rep.violated_invariant._0 : "unknown";
    const seed = rep.failed_seed?.tag === 1 ? rep.failed_seed._0 : 0;
    trap("assert", `Sim invariant "${name}" violated on seed ${seed} (replay: bls verify --seed ${seed}):\n  ${rep.trace.join("\n  ")}`);
  }
}
