// Only turns text into values and back. What the values must look like is written in model.bls.
export const parse_runs = JSON.parse, parse_races = JSON.parse;
export const runs_to_json = JSON.stringify, races_to_json = JSON.stringify, run_to_json = JSON.stringify;

// A wrong answer of our own server is a mistake in the program and stops it. A run comes from anywhere, so it fails.
export function parse_run(json) {
  const r = JSON.parse(json);
  if (typeof r?.day !== "string" || typeof r.note !== "string" || typeof r.km !== "number" || typeof r.minutes !== "number") throw new Error("not a run");
  return { id: 0, day: r.day, km: r.km, minutes: r.minutes, note: r.note };
}
