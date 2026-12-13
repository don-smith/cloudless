import assert from "node:assert/strict";
import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { installPinnedRuntime } from "./appimage-tools.mjs";

test("an offline runtime override cannot bypass the executable pin", async t => {
  const dir = await mkdtemp(join(tmpdir(), "appimage-runtime-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "runtime"), link = join(dir, "link"), dest = join(dir, "installed");
  await writeFile(input, "another runtime");
  await symlink(input, link);
  await assert.rejects(installPinnedRuntime(link, dest), /Invalid AppImage runtime/);
  await assert.rejects(installPinnedRuntime(input, dest), /digest changed/);
  await assert.rejects(access(dest), { code: "ENOENT" });
});
