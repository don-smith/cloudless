import assert from "node:assert/strict";
import { test } from "node:test";
import { npmCommand } from "./npm-command.mjs";

test("npm runs by name, or through Node on Windows", () => {
  assert.deepEqual(npmCommand(["run", "x"], { platform: "linux", env: {} }), ["npm", ["run", "x"]]);
  assert.deepEqual(npmCommand(["run", "x"], { platform: "win32", env: { npm_execpath: "C:\\npm-cli.js" }, execPath: "node.exe" }),
    ["node.exe", ["C:\\npm-cli.js", "run", "x"]]);
  assert.throws(() => npmCommand([], { platform: "win32", env: {} }), /npm run/);
});
