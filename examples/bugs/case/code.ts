type Payment = "paid" | "failed" | "refunded";

export function notify(state: Payment) {
  switch (state) {
    case "paid": console.log("Order sent"); break;
    case "failed": console.log("Card refused"); break;
  }
}
notify("refunded");
