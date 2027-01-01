// npm on Windows is a `.cmd` file, which Node starts only through a shell. Inside an npm script,
// run npm's own entry point with this Node instead, so no argument ever meets a shell.
export function npmCommand(args, { platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  if (platform !== "win32") return ["npm", args];
  if (!env.npm_execpath) throw new Error("On Windows, start this script with npm run");
  return [execPath, [env.npm_execpath, ...args]];
}
