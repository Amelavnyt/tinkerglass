// End-to-end install flow against fake goggles (host tgd + fake dji_glasses).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { linuxC } from "../../testing.ts";
import { fileURLToPath } from "node:url";
import { buildHostTgd, fakeEnv, makeFakeRoot } from "../../../device/runtime/tgd/test/hostbuild.ts";
import { readBundle, sha256Hex, writeBundle, type BundleMeta, type FileEntry } from "../src/bundle.ts";
import { device, firmwareInfo } from "../src/contract.ts";
import { status, tgdOk } from "../src/tgd.ts";
import { BATTERY_MIN_PERCENT, install, parseBattery, reloadSession, setBootMode, startSession, uninstall } from "../src/install.ts";
import { isRunning, kv, sessionView, watchTiming } from "../src/session.ts";
import { validateManifest } from "../src/mod/manifest.ts";
import { FakeGoggles } from "./fake.ts";
import { tmpDir } from "../../leftovers.ts";
import { connected, switchPermissive } from "../src/selinux.ts";
import { planLocalMods, planMarketplace } from "../src/mod/plan.ts";
import { readInstalledLocalMod, readInstalledMods } from "../src/mod/installed.ts";
import { readModRelease, writeModRelease, type ModReleaseMeta } from "../src/mod/release.ts";
import { githubModSource } from "../src/mod/source.ts";

const { after, before } = linuxC;
// Each test has goggles of its own and mostly waits on tgd's timers: run them side by side.
const cases: [string, () => Promise<void>][] = [];
let sealed = false;
const test = (name: string, fn: () => Promise<void>) => {
  if (sealed) throw new Error(`install test "${name}" comes after the suite that runs them: move it above it`);
  cases.push([name, fn]);
};

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const TMP = tmpDir("install-");
const TGD = join(TMP, "tgd");
const roots: string[] = [];
before(() => buildHostTgd(REPO, TGD));
after(() => {
  for (const r of roots) spawnSync(TGD, ["stop"], { env: fakeEnv(r) });
  rmSync(TMP, { recursive: true, force: true });
});

watchTiming.pollMs = 100;

const fw = firmwareInfo("01.00.1600");
const quiet = () => {};

async function bundle(version: string) {
  const files = new Map<string, Uint8Array>();
  const entry = async (path: string, data: Uint8Array, label: FileEntry["label"], mode: FileEntry["mode"] = "0644") => {
    files.set(path, data);
    return { path, sha256: await sha256Hex(data), size: data.length, mode, label } satisfies FileEntry;
  };
  const txt = (s: string) => new TextEncoder().encode(s);
  const meta: BundleMeta = {
    schema: 2, name: "tinkerglass", version, sdk: device.sdk,
    runtime: {
      files: [
        await entry("bin/tgd", new Uint8Array(readFileSync(TGD)), "exec", "0755"),   // the host build runs "on the device"
        await entry("lib/loader.so", txt("loader"), "lib"),
        await entry("boot.rc", txt("boot rc"), "file"),
      ],
    },
    mods: [
      {
        manifest: validateManifest({ schema: 2, id: "core.display", name: "Display", version, summary: "s", build: { preload: { src: ["d.c"] } } }),
        files: [await entry("core/display.so", txt("display " + version), "lib")],
      },
      {
        manifest: validateManifest({
          schema: 2, id: "background", name: "Background", version, summary: "s", default: true,
          build: { preload: { src: ["b.c"] } }, config: { enabled: { type: "bool", label: "on", default: true } },
        }),
        files: [await entry("mods/background/background.so", txt("bg " + version), "lib")],
      },
    ],
  };
  return readBundle(writeBundle(meta, files), "official");
}

/** Stock-booted fake goggles (enforcing), not yet connected. */
function stock() {
  const root = mkdtempSync(join(TMP, "root-"));
  makeFakeRoot(root);
  roots.push(root);
  return new FakeGoggles(root);
}

/** Connected as tg and the app connect (permissive from then on). */
async function goggles() {
  const dev = stock();
  await connected(dev);
  return dev;
}

test("marketplace install, local RAM composition and removal preserve provenance and configuration", async () => {
  const dev = await goggles();
  const base = await bundle("0.1.1");
  const usbd = new TextEncoder().encode("usbd");
  const entry: FileEntry = { path: "bin/tg-usbd", sha256: await sha256Hex(usbd), size: usbd.length, mode: "0755", label: "exec" };
  const platform = { ...base, files: new Map([...base.files, [entry.path, usbd]]),
    meta: { ...base.meta, runtime: { files: [...base.meta.runtime.files, entry] },
      mods: base.meta.mods.filter((mod) => mod.manifest.id.startsWith("core.")) } };
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  });
  const bytes = new TextEncoder().encode("alpha");
  const file: FileEntry = { path: "mods/alpha/alpha.so", sha256: await sha256Hex(bytes), size: bytes.length, mode: "0644", label: "lib" };
  const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest, files: [file] };
  const archive = writeModRelease(meta, new Map([[file.path, bytes]]));
  const source = githubModSource("https://github.com/owner/tinkerglass-mod-alpha");
  const release = { source, archive, tag: "v1.0.0", releaseId: 1, assetId: 2,
    digest: await sha256Hex(archive), mod: await readModRelease(archive, "v1.0.0") };
  const initial = await planMarketplace(platform, null, [source], [], fw.version, async () => release, async () => release);
  const first = await install(dev, initial.bundle, { mods: ["alpha"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(first.ok, true, first.error);
  const snapshot = await readInstalledMods(dev);
  assert.equal(snapshot?.mods[0].release?.identity.sha256, release.digest);
  const localDev = await goggles();
  const localBase = await install(localDev, initial.bundle, { mods: ["alpha"], bootStart: false },
    { firmware: fw, target: "vendor", log: quiet });
  assert.equal(localBase.ok, true, localBase.error);
  const localManifest = validateManifest({
    schema: 3, id: "beta", name: "Beta", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } },
  });
  const localBytes = new TextEncoder().encode("local beta");
  const localFile: FileEntry = { path: "mods/beta/beta.so", sha256: await sha256Hex(localBytes),
    size: localBytes.length, mode: "0644", label: "lib" };
  const localBundle = { ...platform, source: "local" as const,
    files: new Map([...platform.files, [localFile.path, localBytes]]),
    meta: { ...platform.meta, mods: [...platform.meta.mods, { manifest: localManifest, files: [localFile] }] } };
  const gammaManifest = validateManifest({
    schema: 3, id: "gamma", name: "Gamma", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", requires: { beta: "^1.0.0" }, build: { preload: { src: ["main.c"] } },
  });
  const gammaBytes = new TextEncoder().encode("gamma");
  const gammaFile: FileEntry = { path: "mods/gamma/gamma.so", sha256: await sha256Hex(gammaBytes),
    size: gammaBytes.length, mode: "0644", label: "lib" };
  const gammaMeta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest: gammaManifest, files: [gammaFile] };
  const gammaArchive = writeModRelease(gammaMeta, new Map([[gammaFile.path, gammaBytes]]));
  const gammaSource = githubModSource("https://github.com/owner/tinkerglass-mod-gamma");
  const gamma = { source: gammaSource, archive: gammaArchive, tag: "v1.0.0", releaseId: 3, assetId: 4,
    digest: await sha256Hex(gammaArchive), mod: await readModRelease(gammaArchive, "v1.0.0") };
  const localPlan = await planLocalMods(localBundle, await readInstalledMods(localDev), ["beta"], fw.version,
    async () => release, undefined, { sources: [gammaSource], readLatest: async () => gamma });
  assert.deepEqual(localPlan.changes.map((change) => [change.id, change.action]),
    [["alpha", "keep"], ["gamma", "add"], ["beta", "add-local"]]);
  const localTry = await install(localDev, localPlan.bundle, { mods: ["alpha", "gamma", "beta"], bootStart: false },
    { firmware: fw, target: "ram", log: quiet });
  assert.equal(localTry.ok, true, localTry.error);
  const localSnapshot = await readInstalledMods(localDev);
  assert.equal(localSnapshot?.ram, true);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "alpha")?.release?.identity.sha256, release.digest);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "gamma")?.release?.identity.sha256, gamma.digest);
  assert.equal(localSnapshot?.mods.find((mod) => mod.id === "beta")?.release, null);
  const repeated = await planLocalMods(localBundle, localSnapshot, ["beta"], fw.version,
    async (source) => source.url === gammaSource.url ? gamma : release);
  assert.deepEqual(repeated.changes.map((change) => [change.id, change.action]),
    [["alpha", "keep"], ["gamma", "keep"], ["beta", "replace-with-local"]]);
  assert.ok(localSnapshot);
  const temporary = await planMarketplace(platform, localSnapshot, [], ["gamma"], fw.version,
    async () => release, async () => release,
    [], (mod) => readInstalledLocalMod(localSnapshot, mod, (path) => localDev.pull(path)));
  const priorCommands = localDev.commands.length;
  const temporaryResult = await install(localDev, temporary.bundle, { mods: ["alpha", "beta"], bootStart: false },
    { firmware: fw, target: "ram", log: quiet });
  assert.equal(temporaryResult.ok, true, temporaryResult.error);
  assert.equal((await readInstalledMods(localDev))?.ram, true);
  assert.deepEqual((await readInstalledMods(localDev))?.mods.map((mod) => mod.id).sort(), ["alpha", "beta"]);
  assert.ok(!localDev.commands.slice(priorCommands).some((cmd) => cmd.includes("mount -o remount,rw /vendor")));
  writeFileSync(join(dev.root, "data/tinkerglass/config/alpha.conf"), "value=kept\n");
  const removal = await planMarketplace(platform, snapshot, [], ["alpha"], fw.version, async () => release, async () => release);
  const second = await install(dev, removal.bundle, { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(second.ok, true, second.error);
  assert.equal(readFileSync(join(dev.root, "data/tinkerglass/config/alpha.conf"), "utf8"), "value=kept\n");
  assert.deepEqual((await readInstalledMods(dev))?.mods, []);
});

test("ZIP mod installs unpacked panel and retains it through another install", async () => {
  const dev = await goggles();
  const base = await bundle("0.1.1");
  const usbd = new TextEncoder().encode("usbd");
  const entry: FileEntry = { path: "bin/tg-usbd", sha256: await sha256Hex(usbd), size: usbd.length, mode: "0755", label: "exec" };
  const platform = { ...base, files: new Map([...base.files, [entry.path, usbd]]),
    meta: { ...base.meta, runtime: { files: [...base.meta.runtime.files, entry] },
      mods: base.meta.mods.filter((mod) => mod.manifest.id.startsWith("core.")) } };
  const manifest = validateManifest({ schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { preload: { src: ["main.c"] } }, web: { panel: "web/Panel.svelte" } });
  const lib = new TextEncoder().encode("alpha"), html = new TextEncoder().encode("<p>panel</p>");
  const file: FileEntry = { path: "mods/alpha/alpha.so", sha256: await sha256Hex(lib), size: lib.length, mode: "0644", label: "lib" };
  const meta: ModReleaseMeta = { schema: 1, sdk: device.sdk, manifest, files: [file],
    panel: { entry: "index.html", files: [{ path: "index.html", sha256: await sha256Hex(html), size: html.length }] } };
  const archive = writeModRelease(meta, new Map([[file.path, lib]]), new Map([["index.html", html]]));
  const local = { sha256: await sha256Hex(archive), mod: await readModRelease(archive) };
  const unexpected = async () => { throw new Error("unexpected network"); };
  const firstPlan = await planMarketplace(platform, null, [], [], fw.version, unexpected, unexpected, [local]);
  const first = await install(dev, firstPlan.bundle, { mods: ["alpha"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(first.ok, true, first.error);
  const snapshot = await readInstalledMods(dev);
  assert.ok(snapshot?.mods[0].local);
  const retain = () => readInstalledLocalMod(snapshot, snapshot.mods[0], (path) => dev.pull(path));
  assert.deepEqual((await retain()).mod.panel.get("index.html"), html);
  const secondPlan = await planMarketplace(platform, snapshot, [], [], fw.version, unexpected, unexpected, [], retain);
  const second = await install(dev, secondPlan.bundle, { mods: ["alpha"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(second.ok, true, second.error);
  const installed = await readInstalledMods(dev);
  assert.equal(installed?.mods[0].local?.sha256, local.sha256);
  assert.ok(installed);
  const beta = validateManifest({ schema: 3, id: "beta", name: "Beta", version: "1.0.0", summary: "test",
    sdk: "^1.0.0", platforms: { zv902: "*" }, build: { preload: { src: ["main.c"] } } });
  const betaBytes = new TextEncoder().encode("local beta");
  const betaFile: FileEntry = { path: "mods/beta/beta.so", sha256: await sha256Hex(betaBytes),
    size: betaBytes.length, mode: "0644", label: "lib" };
  const localBundle = { ...platform, source: "local" as const,
    files: new Map([...platform.files, [betaFile.path, betaBytes]]),
    meta: { ...platform.meta, mods: [...platform.meta.mods, { manifest: beta, files: [betaFile] }] } };
  const readLocal = (mod: typeof installed.mods[number]) =>
    readInstalledLocalMod(installed, mod, (path) => dev.pull(path));
  const ramPlan = await planLocalMods(localBundle, installed, ["beta"], fw.version, unexpected, readLocal);
  assert.equal(ramPlan.changes[0].to.localSha256, local.sha256);
  const ramTry = await install(dev, ramPlan.bundle, { mods: ["alpha", "beta"], bootStart: false },
    { firmware: fw, target: "ram", log: quiet });
  assert.equal(ramTry.ok, true, ramTry.error);
  const ramSnapshot = await readInstalledMods(dev);
  assert.ok(ramSnapshot?.ram);
  const retained = ramSnapshot.mods.find((mod) => mod.id === "alpha");
  assert.ok(retained?.local);
  assert.equal(retained.local.sha256, local.sha256);
  assert.deepEqual((await readInstalledLocalMod(ramSnapshot, retained, (path) => dev.pull(path))).mod.panel.get("index.html"), html);
});

test("install preflight rejects before changing device state", async () => {
  const dev = await goggles();
  const prior = dev.commands.length;
  await assert.rejects(install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: quiet, preflight: async () => { throw new Error("snapshot changed"); },
  }), /snapshot changed/);
  assert.deepEqual(dev.commands.slice(prior), []);
});

test("fresh install: staged, committed, started, healthy; no config written (the schema has the defaults)", async () => {
  const dev = await goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.version, "0.1.0");
  assert.equal(s?.session.running, true);
  assert.deepEqual(s?.mods?.map((m) => m.id), ["core.display", "background"]);
  assert.ok(!existsSync(join(dev.root, "data/tinkerglass/config/background.conf")));
  assert.deepEqual(readdirSync(join(dev.root, "data/tinkerglass/uploads")), []);
  assert.ok(!dev.commands.some((c) => /\/data\/local\/tmp|natartos/.test(c)), "nothing uses /data/local/tmp, no natartos lookup");
});

test("a second uploader cannot replace the first uploader's staged files", async () => {
  const one = await goggles(), two = new FakeGoggles(one.root);
  await connected(two);
  const firstPush = one.push.bind(one), opts = { firmware: fw, target: "vendor" as const, log: quiet };
  const plan = { mods: [], bootStart: false };
  const other = await bundle("0.2.0");
  two.push = async () => { throw Error("upload interrupted"); };
  one.push = async (...args) => {
    await firstPush(...args);
    one.push = firstPush;
    await assert.rejects(() => install(two, other, plan, opts), /upload interrupted/);
  };
  const res = await install(one, await bundle("0.1.0"), plan, opts);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.status?.version, "0.1.0");
});

test("a real commit without an install ID never falls back to unguarded finish commands", async () => {
  const dev = await goggles(), shell = dev.sh.bind(dev);
  dev.sh = async (cmd) => {
    const r = await shell(cmd);
    return cmd.includes(" commit ") ? { ...r, out: r.out.replace(/"install_id":"[a-f0-9]+",/, "") } : r;
  };
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /did not return an install ID/);
  assert.ok(!dev.commands.some(c => / (start|settle|finalize|arm|revert|rollback)\b/.test(c)));
});

test("an older UI starting just before commit cannot pass the update health check", async () => {
  const dev = await goggles(), opts = { firmware: fw, target: "vendor" as const, log: quiet };
  const a = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, opts);
  await tgdOk(dev, "stop");
  const shell = dev.sh.bind(dev);
  dev.sh = async cmd => {
    if (cmd.includes(" commit ")) {
      dev.sh = shell;
      assert.equal((await startSession(dev, opts)).ok, true);
    }
    return shell(cmd);
  };
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: true }, { ...opts, healthTimeoutMs: 1500 });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.status?.dir, a.plan.dir);
  assert.equal(res.status?.armed, false);
});

test("abandoned first upload names its own stage for cleanup without removing another upload", async () => {
  const dev = await goggles(), lines: string[] = [];
  const shell = dev.sh.bind(dev);
  let file = "";
  const payload = await bundle("0.1.0");
  dev.push = async path => { file = path; dev.sh = async () => { throw Error("disconnected"); }; throw Error("disconnected"); };
  await assert.rejects(() => install(dev, payload, { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: s => lines.push(s) }), (e: Error) =>
    e.message.includes("disconnected") && e.message.includes(file.split("/files/")[0]));
  dev.sh = shell;
  const stage = file.split("/files/")[0];
  assert.ok(lines.some(s => s.includes(stage)), lines.join("\n"));
  const other = join(dev.root, dirname(stage), "another-upload"); mkdirSync(other);
  await uninstall(dev, true, s => lines.push(s));
  assert.ok(lines.some(s => s.includes("abandoned upload")));
  assert.ok(existsSync(other));
});

test("SELinux: switched once, when the connection opens; no operation probes or switches it again", async () => {
  const dev = await goggles();
  assert.equal(dev.firmware?.version, "01.00.1600");
  assert.equal(dev.selinux, "Permissive");
  assert.equal(dev.permissive, true);
  await connected(dev);
  assert.equal(dev.permissive, true, "a tinkerglass boot or a second connection: no switch");
  const n = dev.commands.length;
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet });
  assert.equal(res.ok, true, res.error);
  assert.equal((await startSession(dev, { log: quiet })).ok, true);
  assert.deepEqual(dev.runconModes, ["Permissive", "Permissive"], "runcon only while permissive (install, start)");
  assert.equal(dev.commands.filter((c) => /busybox devmem/.test(c)).length, 1, "one switch, never back");
  assert.ok(!dev.commands.slice(n).some((c) => /getenforce|devmem/.test(c)), "operations assume permissive");
});

test("update with the old session stopped: previous version removed after health; config kept", async () => {
  const dev = await goggles();
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  await tgdOk(dev, "stop");
  writeFileSync(join(dev.root, "data/tinkerglass/config/background.conf"), "enabled=0\n");
  const res = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.version, "0.2.0");
  assert.deepEqual(s?.other_versions, []);
  assert.equal(readFileSync(join(dev.root, "data/tinkerglass/config/background.conf"), "utf8"), "enabled=0\n");
});

test("an update switches the running session to the new version, without the stock UI in between", async () => {
  const dev = await goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const before = sessionView(await status(dev)).ui;
  const log = () => readFileSync(join(dev.root, "data/tinkerglass/log/tinkerglass.log"), "utf8");
  const stockStarts = () => (log().match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const lines: string[] = [];
  const res = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: (s) => lines.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /switching the running session/.test(l)), lines.join("\n"));
  assert.ok(!lines.some((l) => /stopping the running session/.test(l)));
  assert.match(log(), /switching to .*0\.2\.0/);
  assert.equal(stockStarts(), n, "the stock UI did not come back");
  const s = await status(dev);
  assert.equal(s?.version, "0.2.0");
  assert.ok(sessionView(s).ui !== before, "a new UI");
  assert.ok(kv(first.status?.session.info).tgd > 0);
  assert.equal(kv(s?.session.info).tgd, kv(first.status?.session.info).tgd, "the same supervisor still runs");
  assert.equal(s?.vendor_ro, true);
});

test("an update that never gets healthy is rolled back", async () => {
  const dev = await goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(first.ok, true);
  writeFileSync(join(dev.root, "ui.mode"), "silent");
  const n = dev.commands.length;
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, healthTimeoutMs: 15000 });
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.rollbackError, undefined);
  assert.equal(readlinkSync(join(dev.root, "vendor/tinkerglass/current")), first.plan.dir);
  const sent = dev.commands.slice(n);
  const revert = sent.findIndex((c) => / revert /.test(c));
  assert.ok(revert > 0 && !/ stop\b/.test(sent[revert - 1]), "tgd revert stops the session itself");
  assert.match(readFileSync(join(dev.root, "data/tinkerglass/state/last_crash"), "utf8"), /not healthy/);
});

test("a healthy update whose settle leaves /vendor writable fails, and nothing after it runs", async () => {
  const dev = await goggles();
  await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const lines: string[] = [];
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: (s) => lines.push(s),
    running: () => writeFileSync(join(dev.root, "mounts/ro-fail"), ""),
  });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /not settled: .*NOT read-only/);
  assert.equal(res.suspect, undefined);
  assert.ok(!lines.some((l) => /boot start|is running and healthy/.test(l)), lines.join("\n"));
});

for (const arm of [true, false]) test(`healthy install reports failed ${arm ? "arm" : "disarm"} without rollback`, async () => {
  const dev = await goggles(), state = join(dev.root, "data/tinkerglass/state");
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: arm }, {
    firmware: fw, target: "vendor", log: quiet,
    step: s => { if (s === "finish") {
      if (arm) writeFileSync(join(state, "disabled"), "on");
      else {
        assert.equal(spawnSync(TGD, ["arm"], { env: fakeEnv(dev.root) }).status, 0);
        rmSync(join(state, "armed"));
        mkdirSync(join(state, "armed"));
      }
    } },
  });
  assert.equal(res.ok, false);
  assert.match(String(res.error), arm ? /healthy.*kill switch/ : /healthy.*armed/);
  assert.equal(res.rolledBack, false);
  assert.equal(res.status?.session.running, true);
  if (!arm) assert.equal(res.status?.boot_trigger, false, "still remove the next boot's trigger");
});

test("a successful settle reply must confirm the requested boot setting", async () => {
  const dev = await goggles(), shell = dev.sh.bind(dev);
  dev.sh = cmd => cmd.includes(" settle ") ? Promise.resolve({ out: '{"ok":true,"boot":"off"}', code: 0 }) : shell(cmd);
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, false);
  assert.match(String(res.error), /healthy.*not confirmed/);
  assert.equal(res.rolledBack, false);
});

/** /data/local/tmp with what earlier dev tools and a cut-off uninstall left, and someone else's file. */
function devTmp(dev: FakeGoggles): string {
  const tmp = join(dev.root, "data/local/tmp");
  mkdirSync(join(tmp, "tinkerglass-dev/sub"), { recursive: true });
  writeFileSync(join(tmp, "tinkerglass-dev/sub/f"), "x");
  writeFileSync(join(tmp, "tinkerglass-tgd.0123456789abcdef"), "x");
  writeFileSync(join(tmp, "other"), "x");
  return tmp;
}

/** The pack's reports as dji_sys logs them (tgd.c battery_read): the last one counts. */
function battery(dev: FakeGoggles, soc: number, charging: boolean) {
  const log = join(dev.root, "blackbox/system/system.log");
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, "DUSS7F  : 1,10,real_soc:95,bat_on_charge:1,temperature:250\n" +
    `DUSS7F  : 1,10,real_soc:${soc},bat_on_charge:${charging ? 1 : 0},temperature:310\nsomething else\n`);
}

test("the battery: the last report of the pack's MCU in dji_sys's log", async () => {
  assert.deepEqual(parseBattery("x real_soc:97,bat_on_charge:1,y\nz real_soc:41,bat_on_charge:0,temperature:300\n"), { soc: 41, charging: false });
  assert.deepEqual(parseBattery("real_soc:8,temperature:300"), { soc: 8, charging: false }, "no charge field: not charging");
  assert.deepEqual(parseBattery("DUSS7F  : 1,10,real_soc:63,bat_on_charge:2"), { soc: 63, charging: true });
  assert.equal(parseBattery(""), null);
  assert.equal(parseBattery("real_soc:,bat_on_charge:1"), null, "a report cut short says nothing");
});

test("a real install does not start on a low battery that is not charging; --ignore-battery does", async () => {
  const dev = await goggles();
  battery(dev, BATTERY_MIN_PERCENT - 8, false);
  const prior = dev.commands.length;
  await assert.rejects(install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet }),
    /battery is at 12 % and not charging: charge it to 20 % or plug it in before installing/);
  assert.ok(!existsSync(join(dev.root, "vendor/tinkerglass")), "nothing on /vendor");
  assert.ok(!dev.commands.slice(prior).some((c) => /commit|remount|mkdir/.test(c)), "no upload, no commit");
  const lines: string[] = [];
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false },
    { firmware: fw, target: "vendor", log: (l) => lines.push(l), ignoreBattery: true });
  assert.equal(res.ok, true, res.error);
  assert.match(lines.join("\n"), /warning: .*battery is at 12 %.*installing anyway/);
  // an update reads the battery from the installed tgd's status: the same rule
  await assert.rejects(install(dev, await bundle("0.1.1"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet }),
    /battery is at 12 %/);
  // the way back is never refused: uninstall only warns
  const out: string[] = [];
  await uninstall(dev, false, (l) => out.push(l));
  assert.match(out.join("\n"), /warning: .*battery is at 12 %.*before uninstalling/);
  assert.ok(!existsSync(join(dev.root, "vendor/tinkerglass")));
});

test("a low battery that charges, a RAM try and an unknown battery do not stop an install", async () => {
  const charging = await goggles();
  battery(charging, 5, true);
  assert.equal((await install(charging, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet })).ok, true);
  const ram = await goggles();
  battery(ram, 5, false);
  assert.equal((await install(ram, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet })).ok, true, "a RAM try writes no /vendor");
  const unknown = await goggles();   // no report in the log
  assert.equal((await install(unknown, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet })).ok, true);
});

test("uninstall keeps settings and removes everything on /vendor", async () => {
  const dev = await goggles();
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  writeFileSync(join(dev.root, "data/tinkerglass/config/background.conf"), "picture=Aurora\n");
  const tmp = devTmp(dev);
  const lines: string[] = [];
  await uninstall(dev, false, (s) => lines.push(s));
  assert.ok(!existsSync(join(dev.root, "vendor/tinkerglass")));
  assert.deepEqual(readdirSync(tmp), ["other"], "dev tools' files and tgd copies go; others stay");
  assert.doesNotMatch(lines.join("\n"), /stay on \/vendor/);
  assert.ok(existsSync(join(dev.root, "data/tinkerglass/config/background.conf")));
  assert.equal(await status(dev), null);
});

test("uninstall keeps a version in use; after a restart, uninstall runs a copy of its tgd, which removes it", async () => {
  const dev = await goggles();
  mkdirSync(join(dev.root, "data/local/tmp"), { recursive: true });
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const vendor = join(dev.root, "vendor/tinkerglass"), dir = readlinkSync(join(vendor, "current"));
  const fd = openSync(join(vendor, dir, "index"), "r");   // a process outliving the session (tg-usbd) holds it
  const lines: string[] = [];
  try {
    assert.equal((await uninstall(dev, false, (s) => lines.push(s))).left, 1);
  } finally { closeSync(fd); }
  assert.match(lines.join("\n"), /1 old version\(s\) were still in use .* never started again; the next install deletes them/);
  assert.deepEqual(readdirSync(vendor), [dir]);
  assert.equal(await status(dev), null);
  lines.length = 0;
  const ran = dev.commands.length;
  assert.equal((await uninstall(dev, false, (s) => lines.push(s))).left, 0);
  assert.match(lines.join("\n"), /still on \/vendor from an earlier uninstall/);
  assert.ok(!existsSync(vendor));
  assert.ok(!existsSync(join(dev.root, "mounts/vendor.rw")), "/vendor read-only again");
  const run = dev.commands.slice(ran).filter((c) => / uninstall /.test(c));
  assert.equal(run.length, 1);
  assert.match(run[0], /^'\/data\/local\/tmp\/tinkerglass-tgd\.[0-9a-f]{16}' uninstall /, "a copy outside /vendor runs");
  assert.deepEqual(readdirSync(join(dev.root, "data/local/tmp")), [], "the copy is removed");
  lines.length = 0;
  const tmp = devTmp(dev);
  assert.equal((await uninstall(dev, false, (s) => lines.push(s))).left, null);
  assert.match(lines.join("\n"), /nothing installed/);
  assert.deepEqual(readdirSync(tmp), ["other"]);
});

test("a leftover's older tgd: never run from /vendor; dirs it leaves count as still in use", async () => {
  const dev = await goggles();
  mkdirSync(join(dev.root, "data/local/tmp"), { recursive: true });
  const leftover = (keep: boolean) => {
    const bin = join(dev.root, "vendor/tinkerglass/v0.0.9-old/bin/tgd");
    mkdirSync(dirname(bin), { recursive: true });
    // like a tgd without leave_vendor_image: deleting its own running binary would keep /vendor rw
    writeFileSync(bin, `#!/bin/sh\ncase "$0" in *vendor/tinkerglass/*) echo '{"ok":false,"error":"ran from /vendor"}'; exit 1;; esac\n` +
      `${keep ? "" : `rm -rf "$TG_ROOT/vendor/tinkerglass"\n`}echo '{"ok":true}'\n`);
    chmodSync(bin, 0o755);
  };
  leftover(true);
  const lines: string[] = [];
  assert.equal((await uninstall(dev, true, (s) => lines.push(s))).left, 1);
  assert.match(lines.join("\n"), /1 old version\(s\) were still in use/);
  leftover(false);
  assert.equal((await uninstall(dev, true, quiet)).left, 0);
  assert.ok(!existsSync(join(dev.root, "vendor/tinkerglass")));
  assert.deepEqual(readdirSync(join(dev.root, "data/local/tmp")), []);
});

test("a firmware without a boot trigger installs the rc but does not arm", async () => {
  const dev = await goggles();
  const lines: string[] = [];
  const unknown = firmwareInfo(null);
  assert.equal(unknown.bootStart, false);
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: unknown, target: "vendor", log: (s) => lines.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.ok(lines.some((l) => /no known boot trigger/.test(l)));
  assert.equal((await status(dev))?.boot_start_installed, true, "the rc is part of the version");
  assert.equal((await status(dev))?.armed, false);
});

test("install with --boot-start arms boot start and plants the trigger", async () => {
  const dev = await goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.armed, true);
  assert.equal(s?.boot_trigger, true);
  const tag = readFileSync(join(dev.root, "cache/upgrade_test/upgrade_info"), "utf8");
  assert.match(tag, /upgrade_tag:client_saved_cmd_size/);
});

test("start at power-on turned off during the final check: the install leaves it off", async () => {
  const dev = await goggles();
  let off = false;
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, {
    firmware: fw, target: "vendor", log: quiet,
    running: () => { off = true; },          // the early report: the check is still to come
    bootStartWanted: () => !off,
  });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.armed, false);
  assert.equal(s?.boot_trigger, false);
});

test("tg boot never|off|on: the kill switch and boot start, no step in between opening more", async () => {
  const dev = await goggles();
  const res = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(res.ok, true, res.error);
  const mode = async () => {
    const s = await status(dev);
    return { never: s?.disabled, armed: s?.armed, trigger: s?.boot_trigger, running: s?.session.running };
  };

  await setBootMode(dev, "never");
  assert.deepEqual(await mode(), { never: true, armed: true, trigger: true, running: false },
    "the session stops; the trigger stays for the next boot to prove the handoff (tgd boot then removes it)");
  const byHand = await startSession(dev, { log: quiet }).catch((e: Error) => ({ ok: false, error: e.message }));
  assert.equal(byHand.ok, false, "not even started by hand");
  assert.equal((await status(dev))?.session.running, false);

  await setBootMode(dev, "off");
  assert.deepEqual(await mode(), { never: false, armed: false, trigger: false, running: false });

  await setBootMode(dev, "never");
  await setBootMode(dev, "on");
  assert.deepEqual(await mode(), { never: false, armed: true, trigger: true, running: false });

  // arming that fails leaves the kill switch as it was
  await setBootMode(dev, "off");
  await setBootMode(dev, "never");
  rmSync(join(dev.root, "vendor/tinkerglass/boot.rc"));
  await assert.rejects(setBootMode(dev, "on"), /boot start is not installed/);
  assert.deepEqual(await mode(), { never: true, armed: false, trigger: false, running: false });
});

test("RAM try: tgd mounts it, nothing persistent on /vendor; data dirs get the contract mode", async () => {
  const dev = await goggles();
  mkdirSync(join(dev.root, "vendor/tinkerglass"));
  const res = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "ram", log: quiet });
  assert.equal(res.ok, true, res.error);
  const s = await status(dev);
  assert.equal(s?.ram, true);
  assert.equal(s?.tree, null);
  assert.ok(!existsSync(join(dev.root, "mounts/remount.log")), "/vendor never remounted");
  assert.equal((statSync(join(dev.root, "data/tinkerglass")).mode & 0o777).toString(8), "771");
  assert.ok(!dev.commands.some((c) => /mount -t tmpfs|mkdir -p '?\/vendor/.test(c)), "host code mounts nothing on /vendor");
  await uninstall(dev, false, quiet);
  assert.ok(!existsSync(join(dev.root, "mounts/vendor/tinkerglass.tmpfs")));
});

test("RAM try over an installed version does not remount vendor or change boot start", async () => {
  const dev = await goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: true }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(first.ok, true, first.error);
  const before = await status(dev);
  const remounts = readFileSync(join(dev.root, "mounts/remount.log"), "utf8");
  const result = await install(dev, await bundle("0.2.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "ram", log: quiet });
  assert.equal(result.ok, true, result.error);
  const after = await status(dev);
  assert.equal(after?.ram, true);
  assert.equal(after?.version, "0.2.0");
  assert.equal(after?.armed, before?.armed);
  assert.equal(after?.boot_trigger, before?.boot_trigger);
  assert.equal(readFileSync(join(dev.root, "mounts/remount.log"), "utf8"), remounts);
});

test("natartos files: a RAM try leaves them, a real install removes them", async () => {
  const dev = await goggles();
  mkdirSync(join(dev.root, "vendor/natartos"), { recursive: true });
  writeFileSync(join(dev.root, "vendor/natartos/manifest.json"), '{"natartos_version": "v0.1.0-test", "x": 1}');
  const ram = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet, replaceNatartos: true });
  assert.equal(ram.ok, true, ram.error);
  assert.ok(existsSync(join(dev.root, "vendor/natartos")), "RAM try keeps them");
  const real = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, replaceNatartos: true });
  assert.equal(real.ok, true, real.error);
  assert.ok(!existsSync(join(dev.root, "vendor/natartos")), "real install removes them");
  assert.equal((await status(dev))?.ram, false);
});

test("natartos-era leftovers in /data go with a real install, also without /vendor/natartos", async () => {
  const dev = await goggles();
  const tmp = join(dev.root, "data/local/tmp");
  mkdirSync(join(tmp, "eyepiece"), { recursive: true });
  for (const f of ["eyepiece/eyepiece_bridge", "eyepiece.lock", "eyepiece.log", "eyepiece.log.1", "fb_shared", "other.txt"])
    writeFileSync(join(tmp, f), "x");
  const ram = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet, replaceNatartos: true });
  assert.equal(ram.ok, true, ram.error);
  assert.ok(existsSync(join(tmp, "eyepiece")), "RAM try keeps them");
  const real = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet, replaceNatartos: true });
  assert.equal(real.ok, true, real.error);
  for (const f of ["eyepiece", "eyepiece.lock", "eyepiece.log", "eyepiece.log.1", "fb_shared"])
    assert.ok(!existsSync(join(tmp, f)), `${f} removed`);
  assert.ok(existsSync(join(tmp, "other.txt")), "anything else stays");
});

test("without the natartos migration an install leaves natartos and its leftovers alone", async () => {
  const dev = await goggles();
  mkdirSync(join(dev.root, "vendor/natartos"), { recursive: true });
  mkdirSync(join(dev.root, "data/local/tmp/eyepiece"), { recursive: true });
  const real = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  assert.equal(real.ok, true, real.error);
  assert.ok(existsSync(join(dev.root, "vendor/natartos")) && existsSync(join(dev.root, "data/local/tmp/eyepiece")));
  assert.ok(!dev.commands.some((c) => /natartos|\/data\/local\/tmp/.test(c)), "not even looked for");
});

test("the mods count as running at the loader's early report; finalize still waits for tgd's check", async () => {
  const dev = await goggles();
  await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  let at = -1;
  const n = dev.commands.length;
  const phases: string[] = [];
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: quiet,
    running: (s) => { at = dev.commands.length; assert.ok(isRunning(s)); },
    session: (p) => phases.push(p.phase),
  });
  assert.equal(res.ok, true, res.error);
  assert.ok(at > 0, "running was reported");
  assert.ok(!dev.commands.slice(n, at).some((c) => / settle /.test(c)), "nothing settled before the report");
  assert.ok(dev.commands.slice(at).some((c) => / settle /.test(c)), "settled afterwards");
  assert.equal(phases.at(-1), "healthy");
});

test("a start that looks fine early but never gets healthy is still rolled back", async () => {
  const dev = await goggles();
  const first = await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  writeFileSync(join(dev.root, "ui.mode"), "report-then-crash");
  let early = false;
  const res = await install(dev, await bundle("0.2.0"), { mods: [], bootStart: false }, {
    firmware: fw, target: "vendor", log: quiet, healthTimeoutMs: 15000,
    running: () => { early = true; writeFileSync(join(dev.root, "ui.crash"), "crash"); },
  });
  assert.equal(early, true, "the early report was seen");
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(readlinkSync(join(dev.root, "vendor/tinkerglass/current")), first.plan.dir);
});

test("settings: a running session reloads its UI, without the stock UI in between", async () => {
  const dev = await goggles();
  await install(dev, await bundle("0.1.0"), { mods: ["background"], bootStart: false }, { firmware: fw, target: "vendor", log: quiet });
  const before = sessionView(await status(dev)).ui;
  const stockStarts = () => (readFileSync(join(dev.root, "data/tinkerglass/log/tinkerglass.log"), "utf8").match(/starting the stock UI/g) ?? []).length;
  const n = stockStarts();
  const r = await reloadSession(dev, { log: quiet });
  assert.equal(r.ok, true);
  const after = sessionView(r.status);
  assert.ok(after.ui && after.ui !== before, "a new UI");
  assert.equal(stockStarts(), n, "the stock UI did not come back");
});

test("SELinux stays enforcing (no known address): the connection opens, status works, what needs permissive refuses", async () => {
  const dev = stock();
  dev.switchable = false;
  await connected(dev);   // polls the mode for ~6 s before giving up, as on the goggles
  assert.equal(dev.permissive, false);
  assert.equal(dev.selinux, "Enforcing");
  assert.equal(await status(dev), null, "status works: nothing installed");
  const why = /SELinux stays enforcing: firmware 01\.00\.1600 has no known selinux_state address; status, logs and the shell work, installing and starting the mods don't$/;
  await assert.rejects(install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet }), why);
  await assert.rejects(startSession(dev, { log: quiet }), why);
  await assert.rejects(reloadSession(dev, { log: quiet }), why);
  await assert.rejects(setBootMode(dev, "on"), why);
  await assert.rejects(uninstall(dev, false, quiet), why);
  assert.deepEqual(dev.runconModes, [], "no runcon");
  assert.ok(!dev.commands.some((c) => /\bcommit\b|tgd (arm|disarm|safe|uninstall)/.test(c)), "no commit, no boot start change");
  // the kill switch is only a state file: tried, not refused (here tgd fails: nothing installed)
  await assert.rejects(setBootMode(dev, "never"), (e: Error) => !why.test(e.message));
  assert.ok(dev.commands.some((c) => /safe on/.test(c)));
});

test("a build the firmware list does not know: no kernel write until the user says yes to it", async () => {
  const dev = stock();
  dev.build = "10.00.99.99";          // a DJI update, say: its selinux_state may be elsewhere
  await connected(dev);
  assert.equal(dev.selinux, "Enforcing");
  assert.equal(dev.permissive, false);
  assert.equal(dev.selinuxSkipped, true);
  assert.ok(!dev.commands.some((c) => /devmem/.test(c)), "no devmem at all");
  const why = /SELinux stays enforcing: firmware unknown is not in tinkerglass's firmware list, so nothing was written to its kernel/;
  await assert.rejects(install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet }), why);
  await assert.rejects(uninstall(dev, false, quiet), why);
  // the yes: the same switch as on a known build
  assert.equal(await switchPermissive(dev), true);
  assert.equal(dev.selinux, "Permissive");
  assert.equal(dev.selinuxSkipped, false);
  assert.equal((await install(dev, await bundle("0.1.0"), { mods: [], bootStart: false }, { firmware: fw, target: "ram", log: quiet })).ok, true);
  // asked for up front (tg with TG_UNTESTED_FIRMWARE=1)
  const cli = stock();
  cli.build = "10.00.99.99";
  await connected(cli, { untested: true });
  assert.equal(cli.permissive, true);
  assert.equal(cli.selinuxSkipped, false);
  // a known build switches at once, as before
  const known = stock();
  await connected(known);
  assert.equal(known.permissive, true);
  assert.equal(known.selinuxSkipped, false);
});

test("a reconnect that did not finish leaves the SELinux mode unknown: refused as unknown", async () => {
  const dev = stock();
  dev.permissive = false;   // what a transport sets before connected() runs again
  await assert.rejects(startSession(dev, { log: quiet }), /the SELinux mode is not known/);
  assert.deepEqual(dev.runconModes, [], "no runcon");
});

linuxC.describe("install", { concurrency: 8 }, () => {
  for (const [name, fn] of cases) linuxC.test(name, fn);
});
sealed = true;
