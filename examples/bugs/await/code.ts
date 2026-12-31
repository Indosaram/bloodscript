async function save(order: string) {
  throw new Error(order + " was not stored");
}

export async function checkout() {
  save("Order 42");
  console.log("Thanks for your order");
}
checkout();
