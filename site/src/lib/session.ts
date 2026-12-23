import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const sessionCommands = () =>
  readFileSync(resolve("..", "tasks", "session.txt"), "utf8")
    .replaceAll("\r", "")
    .split(/^@ .*\n/m)
    .slice(1)
    .map((c) => c.split("\n")[0]);
