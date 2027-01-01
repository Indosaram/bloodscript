// Random BloodScript programs and arguments for them. The same seed always gives the same program.
export const rng = (s) => {
  s = (s * 2654435761) >>> 0 || 1;
  for (let i = 0; i < 4; i++) {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
  }
  return (k) => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s % k;
  };
};
const T = (k, ...a) => ({ k, a });
export const tn = (t) =>
  t.k === "Tup" ? "(" + t.a.map(tn).join(", ") + ")" : t.a.length ? t.k + "<" + t.a.map(tn).join(", ") + ">" : t.k;
const I = ["i32", "u32", "i64", "u64"],
  eq = (a, b) => tn(a) === tn(b);
export const hdr =
  "let DEF_A: i32 = -3\nfn def_n() -> u32 { 2u32 }\nexport struct P { a: i32 = DEF_A, b: str = \"d\", c: Option<i64> = Some(-1i64) }\nexport enum E { A, B(i32), C { x: str = \"e\", y: f64 = -0.5 }, D(List<i32>) }\nexport struct W<T> { v: T, n: u32 = def_n() }\nexport enum R { Leaf(str), Node(List<R>) }\n";
export function program(seed, nf = 8) {
  const r = rng(seed),
    pick = (a) => a[r(a.length)];
  const prim = () => T(pick(["i32", "i32", "i32", "u32", "i64", "u64", "f64", "bool", "str", "str"]));
  const keyT = () => T(pick(["i32", "str", "i64", "bool", "u32", "u64"]));
  const ty = (d = 2) => {
    if (d <= 0 || r(3) === 0) return prim();
    switch (r(9)) {
      case 0:
      case 1:
        return T("List", ty(d - 1));
      case 2:
        return T("Option", ty(d - 1));
      case 3:
        return T("Tup", ty(d - 1), ty(d - 1));
      case 4:
        return T("P");
      case 5:
        return T("E");
      case 6:
        return T("Map", r(4) ? keyT() : T("Tup", keyT(), keyT()), ty(d - 1));
      case 7:
        return T("Set", keyT());
      case 8:
        return r(2) ? T("W", ty(d - 1)) : T("R");
    }
  };
  let id = 0,
    fns = [];
  const strs = [
    '""',
    '"a"',
    '"ab,c"',
    '" x "',
    '"é"',
    '"🙂"',
    '"a🙂b"',
    '"ABC"',
    '"10"',
    '"-7"',
    '"1.5"',
    '"\\n\\t"',
    '"ß"',
    '"İ"',
    '"aaaa"',
  ];
  const lit = (t) => {
    switch (t.k) {
      case "i32":
        return pick(["0", "1", "2", "3", "7", "-1", "-5", "100", "2147483647", "(-2147483647)", "65536"]).replace(
          /^-.*/,
          (x) => "(" + x + ")",
        );
      case "u32":
        return pick(["0u32", "1u32", "2u32", "5u32", "4294967295u32", "31u32"]);
      case "i64":
        return pick(["0i64", "1i64", "3i64", "(-2i64)", "9223372036854775807i64", "4294967296i64", "(-9223372036854775807i64)"]);
      case "u64":
        return pick(["0u64", "1u64", "3u64", "18446744073709551615u64", "9007199254740993u64"]);
      case "f64":
        return pick([
          "0.0",
          "1.0",
          "1.5",
          "(-2.5)",
          "(-0.0)",
          "1000000.0",
          "0.1",
          "(0.0 / 0.0)",
          "(1.0 / 0.0)",
          "123456789012345680000.0",
          "0.000001",
          "0.0000001",
        ]);
      case "bool":
        return pick(["true", "false"]);
      case "str":
        return pick(strs);
    }
  };
  function ex(t, d, e) {
    const vs = e.filter((v) => eq(v.t, t));
    if (vs.length && r(d <= 0 ? 2 : 3) !== 0) return pick(vs).n;
    const p = I.includes(t.k) || ["f64", "bool", "str"].includes(t.k);
    if (d <= 0 && p) return lit(t);
    const g = (x) => ex(x, d - 1, e);
    if (p && r(5) === 0) return lit(t);
    if (d > 0) {
      const c = r(16);
      if (c === 0) return "(if " + g(T("bool")) + " { " + g(t) + " } else { " + g(t) + " })";
      if (c === 1) {
        const x = ty(1),
          n = "m" + id++;
        return (
          "(match " +
          g(T("Option", x)) +
          " { None => " +
          g(t) +
          ", Some(" +
          n +
          ") => " +
          ex(t, d - 1, [...e, { n, t: x }]) +
          " })"
        );
      }
      if (c === 2) {
        const n = "m" + id++,
          q = "m" + id++;
        return (
          "(match " +
          g(T("E")) +
          " { A => " +
          g(t) +
          ", B(" +
          n +
          ") if " +
          n +
          " > 2 => " +
          ex(t, d - 1, [...e, { n, t: T("i32") }]) +
          ", C { x: " +
          q +
          ", .. } => " +
          ex(t, d - 1, [...e, { n: q, t: T("str") }]) +
          ", _ => " +
          g(t) +
          " })"
        );
      }
      if (c === 3) return "(" + g(T("Option", t)) + " ?? " + g(t) + ")";
      if (c === 4) {
        const f = fns.filter((f) => eq(f.ret, t));
        if (f.length) {
          const x = pick(f);
          return x.name + "(" + x.ps.map((p) => g(p.t)).join(", ") + ")";
        }
      }
      if (c === 5) {
        const l = T("List", t);
        if (d > 1) return g(l) + "[" + ex(T("i32"), 0, e) + "]";
      }
      if (c === 6) {
        const u = ty(1),
          s = r(2) ? T("Tup", t, u) : T("Tup", u, t);
        return g(s) + (eq(s.a[0], t) ? ".0" : ".1");
      }
      if (c === 7) {
        const x = ty(1),
          a = "a" + id++,
          b = "b" + id++;
        return (
          g(T("List", x)) +
          ".fold(" +
          g(t) +
          ", fn(" +
          a +
          ", " +
          b +
          ") { " +
          ex(t, d - 1, [...e, { n: a, t }, { n: b, t: x }]) +
          " })"
        );
      }
      if (c === 8) return g(T("W", t)) + ".v";
    }
    switch (t.k) {
      case "i32":
        switch (r(9)) {
          case 0:
          case 1:
            return "(" + g(t) + " " + pick(["+", "-", "*", "/", "%"]) + " " + g(t) + ")";
          case 2:
            return g(T("str")) + ".len()";
          case 3:
            return g(T("List", ty(1))) + ".len()";
          case 4:
            return "(" + g(t) + " " + pick(["&", "|", "^", "<<", ">>"]) + " " + g(t) + ")";
          case 5:
            return g(T(pick(["f64", "u32", "i64", "u64"]))) + ".to_i32()";
          case 6:
            return g(T("P")) + ".a";
          case 7:
            return "(" + g(T("str")) + ".index_of(" + g(T("str")) + ") ?? -1)";
          case 8:
            return "(" + g(T("str")) + ".parse_i32() ?? " + g(t) + ")";
        }
      case "u32":
      case "i64":
      case "u64":
        switch (r(4)) {
          case 0:
            return "(" + g(t) + " " + pick(["+", "-", "*", "/", "%"]) + " " + g(t) + ")";
          case 1:
            return "(" + g(t) + " " + pick(["&", "|", "^", "<<", ">>"]) + " " + g(t) + ")";
          case 2:
            return g(T(pick([...I, "f64"].filter((x) => x !== t.k)))) + ".to_" + t.k + "()";
          case 3:
            return g(t) + "." + pick(["wrapping_add", "wrapping_sub", "wrapping_mul"]) + "(" + g(t) + ")";
        }
      case "f64":
        switch (r(4)) {
          case 0:
          case 1:
            return "(" + g(t) + " " + pick(["+", "-", "*", "/"]) + " " + g(t) + ")";
          case 2:
            return g(T(pick(I))) + ".to_f64()";
          case 3:
            return g(t) + "." + pick(["abs", "sqrt", "floor", "ceil"]) + "()";
        }
      case "bool":
        switch (r(8)) {
          case 0: {
            const x = T(pick([...I, "f64", "str"]));
            return "(" + g(x) + " " + pick(["<", "<=", ">", ">="]) + " " + g(x) + ")";
          }
          case 1:
          case 2: {
            const x = ty(2);
            return "(" + g(x) + " " + pick(["==", "!="]) + " " + g(x) + ")";
          }
          case 3:
            return "(" + g(t) + " " + pick(["&&", "||"]) + " " + g(t) + ")";
          case 4:
            return "(!" + g(t) + ")";
          case 5:
            return g(T("str")) + "." + pick(["contains", "starts_with", "ends_with"]) + "(" + g(T("str")) + ")";
          case 6: {
            const x = ty(1),
              n = "q" + id++;
            return g(T("List", x)) + "." + pick(["any", "all"]) + "(fn(" + n + ") { " + ex(t, d - 1, [...e, { n, t: x }]) + " })";
          }
          case 7: {
            const k = keyT();
            return g(T("Set", k)) + ".has(" + g(k) + ")";
          }
        }
      case "str":
        switch (r(8)) {
          case 0:
          case 1:
            return '"<$' + "{" + g(ty(2)) + '}>"';
          case 2:
            return "(" + g(t) + ").to_" + pick(["upper", "lower"]) + "()";
          case 3:
            return g(t) + ".trim()";
          case 4:
            return g(t) + ".replace(" + lit(T("str")) + ", " + g(t) + ")";
          case 5:
            return g(t) + ".slice(" + lit(T("i32")) + ", " + g(T("i32")) + ")";
          case 6:
            return g(t) + ".join(" + g(T("List", t)) + ")";
          case 7:
            return '"$' + "{" + g(t) + "}$" + "{" + g(t) + '}"';
        }
      case "List": {
        const x = t.a[0];
        switch (r(d > 0 ? 10 : 2)) {
          case 0:
          case 1:
            return "[" + Array.from({ length: d > 0 ? 1 + r(3) : 1 }, () => ex(x, d - 1, e)).join(", ") + "]";
          case 2: {
            const y = ty(1),
              n = "v" + id++;
            return g(T("List", y)) + ".map(fn(" + n + ") { " + ex(x, d - 1, [...e, { n, t: y }]) + " })";
          }
          case 3: {
            const n = "v" + id++;
            return g(t) + ".filter(fn(" + n + ") { " + ex(T("bool"), d - 1, [...e, { n, t: x }]) + " })";
          }
          case 4:
            return g(t) + ".reverse()";
          case 5:
            return g(t) + ".concat(" + g(t) + ")";
          case 6:
            return g(t) + ".slice(0, " + g(T("i32")) + ")";
          case 7:
            if (x.k === "str") return g(x) + ".split(" + g(x) + ")";
            if (x.k === "i32") {
              const a = "s" + id++,
                b = "s" + id++;
              return (
                g(t) +
                ".sort_by(fn(" +
                a +
                ", " +
                b +
                ") { if " +
                a +
                " < " +
                b +
                " { -1 } else if " +
                a +
                " > " +
                b +
                " { 1 } else { 0 } })"
              );
            }
            return g(t) + ".copy()";
          case 8:
            return ["i32", "str", "i64", "u32", "u64", "bool"].includes(x.k) ? g(T("Set", x)) + ".values()" : g(t) + ".copy()";
          case 9: {
            const k = keyT();
            return g(T("Map", k, x)) + ".values()";
          }
        }
      }
      case "Option": {
        const x = t.a[0];
        switch (r(d > 0 ? 6 : 2)) {
          case 0:
            return "mk_none_" + reg("none", t) + "()";
          case 1:
            return "Some(" + ex(x, d - 1, e) + ")";
          case 2:
            return g(T("List", x)) + ".get(" + ex(T("i32"), 0, e) + ")";
          case 3: {
            const y = ty(1),
              n = "o" + id++;
            return g(T("Option", y)) + ".map(fn(" + n + ") { " + ex(x, d - 1, [...e, { n, t: y }]) + " })";
          }
          case 4: {
            const n = "o" + id++;
            return g(T("List", x)) + ".find(fn(" + n + ") { " + ex(T("bool"), d - 1, [...e, { n, t: x }]) + " })";
          }
          case 5: {
            const k = keyT();
            return g(T("Map", k, x)) + ".get(" + g(k) + ")";
          }
        }
      }
      case "Tup":
        return "(" + t.a.map((x) => ex(x, d - 1, e)).join(", ") + ")";
      case "P":
        return d <= 0 && r(3) === 0
          ? "(P {})"
          : r(4) === 0
            ? "(P { b: " + ex(T("str"), d - 1, e) + " })"
            : r(3) || d <= 0
              ? "(P { a: " +
                  ex(T("i32"), d - 1, e) +
                  ", b: " +
                  ex(T("str"), d - 1, e) +
                  ", c: " +
                  ex(T("Option", T("i64")), d - 1, e) +
                  " })"
              : "(P { a: " + g(T("i32")) + ", .." + g(t) + " })";
      case "W":
        return r(3) === 0
          ? "(W { v: " + ex(t.a[0], d - 1, e) + " })"
          : "(W { v: " + ex(t.a[0], d - 1, e) + ", n: " + ex(T("u32"), d - 1, e) + " })";
      case "E":
        return pick([
          () => "E.A",
          () => "E.B(" + ex(T("i32"), d - 1, e) + ")",
          () =>
            r(3) === 0
              ? "(E.C { x: " + ex(T("str"), d - 1, e) + " })"
              : "(E.C { x: " + ex(T("str"), d - 1, e) + ", y: " + ex(T("f64"), d - 1, e) + " })",
          () => "E.D(" + ex(T("List", T("i32")), d - 1, e) + ")",
        ])();
      case "R":
        return d <= 0 || r(2)
          ? "R.Leaf(" + ex(T("str"), d - 1, e) + ")"
          : "R.Node([" + Array.from({ length: 1 + r(2) }, () => g(t)).join(", ") + "])";
      case "Map":
        return "mk_map_" + reg("map", t) + "(" + ex(T("List", T("Tup", ...t.a)), d - 1, e) + ")";
      case "Set":
        return "mk_set_" + reg("set", t) + "(" + ex(T("List", t.a[0]), d - 1, e) + ")";
    }
    throw Error("ex " + tn(t));
  }
  const regs = new Map();
  const reg = (w, t) => {
    const k = w + tn(t);
    if (!regs.has(k)) regs.set(k, { i: regs.size, w, t });
    return regs.get(k).i;
  };
  function block(d, e, ret, loop) {
    let o = "";
    const n = 1 + r(4);
    e = [...e];
    for (let i = 0; i < n; i++) {
      const c = r(12),
        vars = e.filter((v) => v.m);
      if (c < 3) {
        const t = ty(2),
          nm = "x" + id++,
          m = r(2) === 0;
        o += (m ? "var " : "let ") + nm + ": " + tn(t) + " = " + ex(t, 2, e) + "\n";
        e.push({ n: nm, t, m });
      } else if (c < 5 && vars.length) {
        const v = pick(vars);
        o += v.n + " = " + ex(v.t, 2, e) + "\n";
      } else if (c === 5 && d > 0)
        o +=
          "if " +
          ex(T("bool"), 2, e) +
          " {\n" +
          block(d - 1, e, null, loop) +
          "}" +
          (r(2) ? " else {\n" + block(d - 1, e, null, loop) + "}" : "") +
          "\n";
      else if (c === 6 && d > 0) {
        const nm = "i" + id++;
        o += "for " + nm + " in 0.." + (1 + r(5)) + " {\n" + block(d - 1, [...e, { n: nm, t: T("i32") }], null, true) + "}\n";
      } else if (c === 7 && d > 0) {
        const x = ty(1),
          nm = "i" + id++;
        o += "for " + nm + " in " + ex(T("List", x), 1, e) + " {\n" + block(d - 1, [...e, { n: nm, t: x }], null, true) + "}\n";
      } else if (c === 8 || c === 9) {
        const ls = e.filter((v) => v.t.k === "List");
        if (ls.length) {
          const v = pick(ls),
            x = v.t.a[0];
          o +=
            pick([
              () => (loop ? "" : v.n + ".push(" + ex(x, 1, e) + ")"),
              () => v.n + "[" + r(3) + "] = " + ex(x, 1, e),
              () => (loop ? "" : v.n + ".insert(" + r(3) + ", " + ex(x, 1, e) + ")"),
              () => "let _ = " + v.n + ".pop()",
              () => "let _ = " + v.n + ".remove(" + r(3) + ")",
              () => v.n + ".clear()",
            ])() + "\n";
        }
        const ms = e.filter((v) => v.t.k === "Map");
        if (ms.length) {
          const v = pick(ms);
          o +=
            pick([
              () => (loop ? "" : v.n + ".set(" + ex(v.t.a[0], 1, e) + ", " + ex(v.t.a[1], 1, e) + ")"),
              () => "let _ = " + v.n + ".delete(" + ex(v.t.a[0], 1, e) + ")",
              () => v.n + ".clear()",
            ])() + "\n";
        }
      } else if (c === 10 && loop && r(2)) o += "if " + ex(T("bool"), 1, e) + " { " + pick(["break", "continue"]) + " }\n";
      else if (c === 11) o += "print(" + ex(T("str"), 2, e) + ")\n";
    }
    if (ret) o += ex(ret, 3, e) + "\n";
    return o;
  }
  const bty = () => ty(2);
  for (let i = 0; i < nf; i++) {
    const ps = Array.from({ length: r(4) }, (_, j) => ({ n: "p" + i + "_" + j, t: bty() })),
      ret = bty(),
      name = "f" + seed + "_" + i;
    const body = block(2, ps, ret, false);
    fns.push({ name, ps, ret, body });
  }
  let src = hdr;
  for (const { i, w, t } of regs.values())
    src +=
      w === "none"
        ? "fn mk_none_" + i + "() -> " + tn(t) + " { None }\n"
        : w === "map"
          ? "fn mk_map_" +
            i +
            "(xs: List<(" +
            t.a.map(tn).join(", ") +
            ")>, m: " +
            tn(t) +
            " = Map.new()) -> " +
            tn(t) +
            " {\nfor (k, v) in xs { m.set(k, v) }\nm }\n"
          : "fn mk_set_" +
            i +
            "(xs: List<" +
            tn(t.a[0]) +
            ">, m: " +
            tn(t) +
            " = Set.new()) -> " +
            tn(t) +
            " {\nfor k in xs { let _ = m.add(k) }\nm }\n";
  const text = (mark) =>
    src +
    fns
      .map(
        (f) =>
          mark +
          "export fn " +
          f.name +
          "(" +
          f.ps.map((p) => p.n + ": " + tn(p.t)).join(", ") +
          ") -> " +
          tn(f.ret) +
          " {\n" +
          f.body +
          "}\n",
      )
      .join("");
  return { seed, text, fns };
}
export function value(t, r, $, d = 3) {
  const pick = (a) => a[r(a.length)],
    v = (x) => value(x, r, $, d - 1);
  switch (t.k) {
    case "i32":
      return pick([0, 1, 2, 3, -1, 5, 2147483647, -2147483648, 100]);
    case "u32":
      return pick([0, 1, 2, 4294967295, 7]);
    case "i64":
      return pick([0n, 1n, -1n, 5n, 9223372036854775807n, -9223372036854775808n]);
    case "u64":
      return pick([0n, 1n, 2n, 18446744073709551615n]);
    case "f64":
      return pick([0, -0, 1, 1.5, -2.5, NaN, Infinity, 1e21, 1e-7, 0.1, 5e-324]);
    case "bool":
      return r(2) === 1;
    case "str":
      return pick(["", "a", "ab", "a,b", " x\u00a0", "é", "🙂", "a🙂", "ABC", "12", "\ufeffz", "x".repeat(40)]);
    case "List":
      return Array.from({ length: r(4) }, () => v(t.a[0]));
    case "Option":
      return r(3) ? { tag: 1, _0: v(t.a[0]) } : $.None;
    case "Tup":
      return t.a.map(v);
    case "P":
      return { a: v({ k: "i32" }), b: v({ k: "str" }), c: v({ k: "Option", a: [{ k: "i64" }] }) };
    case "W":
      return { v: v(t.a[0]), n: v({ k: "u32" }) };
    case "E":
      return pick([
        () => ({ tag: 0 }),
        () => ({ tag: 1, _0: v({ k: "i32" }) }),
        () => ({ tag: 2, x: v({ k: "str" }), y: v({ k: "f64" }) }),
        () => ({ tag: 3, _0: v({ k: "List", a: [{ k: "i32" }] }) }),
      ])();
    case "R":
      return d <= 0 || r(2) ? { tag: 0, _0: v({ k: "str" }) } : { tag: 1, _0: Array.from({ length: r(3) }, () => v(t)) };
    case "Map": {
      const m = new $.BsMap(),
        k = t.a[0].k === "Tup" ? $.keyTuple([$.keyPrim, $.keyPrim]) : $.keyPrim;
      for (let i = r(4); i--;) $.Map_set(k, m, v(t.a[0]), v(t.a[1]));
      return m;
    }
    case "Set": {
      const m = new $.BsSet();
      for (let i = r(4); i--;) $.Set_add($.keyPrim, m, v(t.a[0]));
      return m;
    }
  }
}
