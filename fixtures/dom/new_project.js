// The page of a fresh project. Beside it are the files `bls build` wrote.
export default async function () {
  const button = () => document.querySelector("button");
  const first = button().textContent;
  button().click();
  button().click();
  return [document.querySelector("h1").textContent, first, button().textContent, document.querySelectorAll("main").length];
}
