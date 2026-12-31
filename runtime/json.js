// Reading and writing JSON. The converters are those of ffi.js, except where JSON has its own form.
import { BsMap } from "./collections.js";
import { Fail, None, trap } from "./core.js";
import { BoundaryError, jsEnum, jsStr } from "./ffi.js";

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v) => (Number.isFinite(v) ? v : undefined);

export const jsonF64 = {
  in(v, where) {
    if (!Number.isFinite(v)) throw new BoundaryError(where, "f64", v);
    return v;
  },
  out: (v) => (Number.isFinite(v) ? v : trap("json", v + " cannot be written")),
  expected: "f64",
  take: finite,
};
export const jsonOption = (c) => ({
  in: (v, where) => (v === null ? None : { tag: 1, _0: c.in(v, where) }),
  out: (v, ctx) => (v.tag === 1 ? c.out(v._0, ctx) : null),
});
export const jsonMap = (c) => ({
  in(v, where) {
    if (!isObject(v)) throw new BoundaryError(where, "an object", v);
    const out = new BsMap();
    for (const k of Object.keys(v)) {
      const key = jsStr.in(k, where);
      out.entries.set(key, [key, c.in(v[k], where + "." + k)]);
    }
    return out;
  },
  out: (m, ctx) => Object.fromEntries(Array.from(m, ([k, v]) => [k, c.out(v, ctx)])),
});

// Fields are [name in JSON, our name, () => converter, () => default]. Others in the object are ignored.
function fieldsIn(out, fields, v, where) {
  for (const [theirs, ours, c, other] of fields) {
    if (Object.hasOwn(v, theirs)) out[ours] = c().in(v[theirs], where + "." + theirs);
    else if (other) out[ours] = other();
    else throw new BoundaryError(where, "a field " + theirs, v);
  }
  return out;
}
export const jsonStruct = (name, fields) => ({
  in(v, where) {
    if (!isObject(v)) throw new BoundaryError(where, name, v);
    return fieldsIn({}, fields, v, where);
  },
  out: (v, ctx) => Object.fromEntries(fields.map(([theirs, ours, c]) => [theirs, c().out(v[ours], ctx)])),
});
export const jsonEnum = (name, variants) => jsEnum(name, variants, fieldsIn);

export function Json_parse(text, type) {
  try {
    return type.in(JSON.parse(text), "JSON");
  } catch (e) {
    if (e instanceof BoundaryError) throw new Fail(e.where + ": expected " + e.expected + ", got " + e.got);
    if (e instanceof SyntaxError) throw new Fail("not JSON");
    // The stack is used up. Firefox has its own error for that.
    if (e instanceof RangeError || e.name === "InternalError") throw new Fail("nested too deeply");
    throw e;
  }
}
export const Json_text = (value, type) => JSON.stringify(type.out(value));
