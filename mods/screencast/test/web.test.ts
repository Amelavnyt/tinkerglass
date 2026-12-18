// The browser player's HTTP, WebSocket and MP4 parts (bridge/web.c, bridge/fmp4.c) on their own.
// Run: pnpm test (or tsx --test mods/screencast/test/web.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../../host/leftovers.ts";
import { linuxC } from "../../../host/testing.ts";

const { after, before, test } = linuxC;

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = tmpDir("screencast-web-");

before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-I", resolve(HERE, "../bridge"), "-I", resolve(HERE, "../gen"),
    "-o", join(BIN, "web_test"), join(HERE, "web_test.c"), resolve(HERE, "../bridge/web.c"), resolve(HERE, "../bridge/fmp4.c")], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("handshake, request heads, frames, SPS and MP4 segments", () => {
  const r = spawnSync(join(BIN, "web_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `the C test failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
});
