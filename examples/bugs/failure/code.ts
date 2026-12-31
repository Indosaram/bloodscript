function readPort(text: string): number {
  const port = Number(text);
  if (!port) throw new Error("not a port: " + text);
  return port;
}

export const port = readPort("80a");
console.log("listening on " + port);
