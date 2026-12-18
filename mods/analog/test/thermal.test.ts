// radio.log's goggles temperature: the hottest thermal zone (view/thermal.h).
// Run: pnpm test (or tsx --test mods/analog/test/thermal.test.ts)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpDir } from "../../../host/leftovers.ts";
import { linuxC } from "../../../host/testing.ts";

const { after, before, test } = linuxC;

const DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const BIN = tmpDir("tg-thermal-");

before(() => {
  execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", "-std=gnu11", "-o", join(BIN, "thermal_test"), join(DIR, "thermal_test.c")], { stdio: "inherit" });
});
after(() => rmSync(BIN, { recursive: true, force: true }));

test("the hottest thermal zone that reads, with its name", () => {
  const r = spawnSync(join(BIN, "thermal_test"), { encoding: "utf8" });
  assert.equal(r.status, 0, `the C test failed:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
});
