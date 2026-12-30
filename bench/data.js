const first = ["red", "tall", "quiet", "plain", "odd", "clean", "small", "brown"];
const second = ["table", "chair", "house", "desk", "car", "pony", "cookie", "sandwich", "burger", "pizza", "mouse"];
export function make(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ id: i, label: first[i % 8] + " " + second[(i * 7) % 11] + " " + i, count: i % 100 });
  return out;
}
