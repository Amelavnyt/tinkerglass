// What the radio hook may write (view/radio_writes.h) against every message the program builds (view/radio.c).
// Run: pnpm test (or tsx --test mods/analog/test/radio_writes.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../../host/testing.ts";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../../host/leftovers.ts";

const { after, before, test } = linuxC;

const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const REPO = resolve(DIR, "../../..");
const BIN = tmpDir("tg-radio-writes-");

before(() => {
  execFileSync("cc", [
    "-O1", "-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-std=gnu11",
    "-I", join(REPO, "device/sdk"), "-I", join(REPO, "mods/analog/gen"), "-I", join(REPO, "mods/analog/view"),
    "-o", join(BIN, "radio_writes_test"), join(DIR, "radio_writes_test.c"), "-lpthread",
  ], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("the hook writes every word the program sends, and nothing else", () => {
  const r = spawnSync(join(BIN, "radio_writes_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `the C test failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
});
