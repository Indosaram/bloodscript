type User = { name: string };

const body = '{"nmae":"Kim"}';
export const user: User = JSON.parse(body);

console.log("Hello " + user.name);
