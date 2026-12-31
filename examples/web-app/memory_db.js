// A database that is gone when the process ends. Node and Bun both have node:sqlite.
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(":memory:");
db.exec(`
  create table runs (id integer primary key, day text not null, km real not null, minutes real not null, note text not null);
  create table races (id integer primary key, name text not null, day text not null, km real not null);
  insert into runs (day, km, minutes, note) values
    ('2026-11-16', 6, 36.5, 'Easy, along the river'),
    ('2026-11-19', 8, 47, ''),
    ('2026-11-22', 14, 87.5, 'Long run, headwind home'),
    ('2026-11-25', 7, 40, ''),
    ('2026-11-28', 5, 25.4, 'Park run'),
    ('2026-12-01', 8.5, 50, 'Hills, eight times'),
    ('2026-12-06', 16, 99, 'Long run'),
    ('2026-12-16', 5, 31, 'First one after a cold'),
    ('2026-12-19', 10, 54.2, 'Tempo'),
    ('2026-12-22', 7.5, 44.5, ''),
    ('2026-12-27', 18, 110, 'Long run, legs felt good');
  insert into races (name, day, km) values
    ('New Year 10', '2027-01-10', 10),
    ('Harbour Half', '2027-03-14', 21.0975),
    ('City Marathon', '2027-10-03', 42.195);
`);

const unwrap = (v) => {
  if (v === "Null" || v === null || v === undefined) return null;
  if (typeof v === "object" && "_0" in v) return typeof v._0 === "boolean" ? (v._0 ? 1 : 0) : v._0;
  return v;
};

export const select = async (sql, args) => db.prepare(sql).all(...args.map(unwrap));
export const change = async (sql, args) => {
  const res = db.prepare(sql).run(...args.map(unwrap));
  return { rows_affected: BigInt(res.changes), last_insert_id: undefined };
};
