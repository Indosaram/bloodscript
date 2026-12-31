type Seat = { row: number; place: number };

export const taken = new Map<Seat, string>();
taken.set({ row: 4, place: 2 }, "Kim");

console.log(taken.get({ row: 4, place: 2 }) ?? "free");
