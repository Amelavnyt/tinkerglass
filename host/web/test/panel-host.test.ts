import assert from "node:assert/strict";
import { test } from "node:test";
import { validateManifest } from "../../core/src/mod/manifest.ts";
import { device } from "../../core/src/contract.ts";
import { captureOptions, installedPanelAsset, PanelHost, PanelPreferences, type CaptureOptions, type PanelCapture, type PanelOperations, type PanelVideo } from "../src/lib/panel-host.ts";
import { fit } from "../src/lib/panel-capture.ts";
import { PANEL_CSP, panelDocument, panelHeight } from "../src/lib/panel-frame.ts";

test("panel height messages are scoped to the current frame and bounded", () => {
  const source = {} as Window;
  const event = (data: unknown, from = source) => ({ source: from, data }) as MessageEvent<unknown>;
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 420.1 }), source), 421);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 0 }), source), 1);
  for (const height of [-1, Infinity, NaN, 1_000_001, "500"])
    assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height }), source), null);
  assert.equal(panelHeight(event({ type: "other", height: 500 }), source), null);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 500 }, {} as Window), source), null);
  assert.equal(panelHeight(event({ type: "tinkerglass-panel-height", height: 500 }), null), null);
});

test("panel document keeps the doctype and safely embeds host styles", () => {
  const html = '<!doctype html><html><head></head><body><p>panel</p></body></html>';
  const result = panelDocument(html, 'p::after { content: "</script>"; }');
  assert.match(result, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="[^"]+"><script>/);
  assert.ok(result.endsWith(html.slice("<!doctype html>".length)));
  assert.equal((result.match(/<\/script>/gi) ?? []).length, 1);
  assert.ok(result.includes("\\u003c/script>"));
  assert.ok(panelDocument("<div>panel</div>", "").endsWith("<div>panel</div>"));
});

test("a panel's policy keeps it off the network: its own inline code, nothing it could send files to", () => {
  const rules = new Map(PANEL_CSP.split("; ").map((r) => { const [k, ...v] = r.split(" "); return [k, v] as const; }));
  assert.deepEqual(rules.get("default-src"), ["'none'"]);
  assert.deepEqual(rules.get("connect-src"), ["data:", "blob:"], "no fetch, XHR, WebSocket or beacon to a host");
  for (const k of ["img-src", "font-src", "media-src"])
    assert.ok(rules.get(k)!.every((v) => /^(data|blob|mediastream):$/.test(v)), `${k}: no URL of a host`);
  assert.deepEqual(rules.get("script-src"), ["'unsafe-inline'"], "the bundled panel is one inline module");
  assert.deepEqual(rules.get("form-action"), ["'none'"]);
  assert.ok(!PANEL_CSP.includes('"'), "fits the attribute");
  // first in the document: a policy covers only what comes after it, the height reporter included
  const doc = panelDocument("<p>x</p>", "");
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<script>"));
});

function fixture(openVideo?: () => Promise<PanelVideo>, readFile?: (path: string) => Promise<Uint8Array>,
  getPreference?: (key: string) => Promise<string | null>, restartApproved = false, onclose?: () => void,
  startCapture?: (options: CaptureOptions) => Promise<PanelCapture>) {
  const manifest = validateManifest({
    schema: 3, id: "alpha", name: "Alpha", version: "1.0.0", summary: "test",
    platforms: { zv902: "1.0.1600" },
    sdk: "^1.0.0", build: { bins: { tool: { src: ["main.c"] } } },
    menu: [{ label: "Tool", run: "tool" }],
    config: { value: { type: "string", label: "Value", default: "" } },
    data: {
      image: { label: "Image", accept: "image/*", file: "image.jpg", max_kb: 1 },
      small: { label: "Small", accept: "application/octet-stream", file: "small.bin", max_kb: 0.5 },
    },
    web: { panel: "web/Panel.svelte" },
  });
  const calls: string[] = [];
  let releaseRead: ((bytes: Uint8Array) => void) | undefined;
  const ops: PanelOperations = {
    readAsset: async () => new Uint8Array([3]),
    getStatus: async () => ({ installed: true, version: "1.0.0", running: true }),
    getConfig: async () => ({ value: "saved" }),
    setConfig: async (values) => { calls.push(`config:${values.value}`); },
    readData: async () => new Uint8Array([1, 2]),
    writeData: async (slot) => { calls.push(`write:${slot}`); },
    removeData: async (slot) => { calls.push(`remove:${slot}`); },
    readFile: readFile ?? (async (path) => { calls.push(`read:${path}`); return new Uint8Array([1, 2]); }),
    getPreference: getPreference ?? (async (key) => { calls.push(`get:${key}`); return "nv12"; }),
    setPreference: async (key, value) => { calls.push(`set:${key}:${value}`); },
    requestRestart: async () => { calls.push("restart"); return restartApproved; },
    launch: async (index, args) => { calls.push(`launch:${index}:${args.join(",")}`); },
    openVideo: openVideo ?? (async () => ({
      send: async () => { calls.push("send"); },
      recv: async () => new Promise<Uint8Array>((resolve) => { releaseRead = resolve; }),
      close: async () => { calls.push("close"); },
    })),
    startCapture: startCapture ?? (async () => { throw new Error("no capture"); }),
  };
  const channel = new MessageChannel();
  const host = new PanelHost(channel.port1, manifest, ops, onclose);
  let next = 1;
  const request = (method: string, params: object = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => {
      channel.port2.removeEventListener("message", listener);
      channel.port2.close();
      reject(new Error(`panel request timed out: ${method}`));
    }, 5000);
    const listener = (event: MessageEvent<Record<string, unknown>>) => {
      if (event.data.id === id) { clearTimeout(timer); channel.port2.removeEventListener("message", listener); resolve(event.data); }
    };
    channel.port2.addEventListener("message", listener);
    channel.port2.start();
    channel.port2.postMessage({ version: 1, id, method, params });
  });

  return { host, port: channel.port2, calls, request, releaseRead: () => releaseRead?.(new Uint8Array([7])) };
}

test("panel preferences validate requests and propagate storage failures", async () => {
  const f = fixture();
  const failed = fixture(undefined, undefined, async () => { throw new Error("storage denied"); });
  try {
    assert.equal((await f.request("preference.get", { key: "../other" })).ok, false);
    assert.equal((await f.request("preference.set", { key: "format", value: "x".repeat(1025) })).ok, false);
    assert.equal((await f.request("preference.get", { key: "format" })).result, "nv12");
    assert.equal((await f.request("preference.set", { key: "format", value: "h264" })).ok, true);
    assert.deepEqual(f.calls, ["get:format", "set:format:h264"]);
    assert.match(String((await failed.request("preference.get", { key: "format" })).error), /storage denied/);
  } finally {
    for (const panel of [f, failed]) { await panel.host.close(); panel.port.close(); }
  }
});

test("panel restart returns whether the user approved it", async () => {
  const cancelled = fixture();
  const approved = fixture(undefined, undefined, undefined, true);
  try {
    assert.equal((await cancelled.request("restart.request")).result, false);
    assert.equal((await approved.request("restart.request")).result, true);
  } finally {
    for (const panel of [cancelled, approved]) { await panel.host.close(); panel.port.close(); }
  }
});

test("browser preferences persist per mod and reject oversized or corrupt storage", () => {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  const first = new PanelPreferences(storage, "alpha");
  const second = new PanelPreferences(storage, "beta");
  first.set("format", "nv12");
  first.set("__proto__", "safe");
  assert.equal(new PanelPreferences(storage, "alpha").get("format"), "nv12");
  assert.equal(first.get("__proto__"), "safe");
  assert.equal(second.get("format"), null);
  first.set("a", "x".repeat(1024));
  first.set("b", "x".repeat(1024));
  first.set("c", "x".repeat(1024));
  assert.throws(() => first.set("d", "x".repeat(1024)), /size limit/);
  values.set("tinkerglass.panel.alpha.preferences", '{"format":1}');
  assert.throws(() => first.get("format"), /invalid panel preferences/);
});

test("panel file reads validate paths and bounds and report device errors", async () => {
  const panel = fixture();
  const oversized = fixture(undefined, async () => new Uint8Array(device.limits.ram_bytes + 1));
  const failed = fixture(undefined, async () => { throw new Error("device read failed"); });
  try {
    for (const path of ["relative", "/data/../vendor/x", "/data//x", "/data/x\0", "/"])
      assert.equal((await panel.request("file.get", { path })).ok, false);
    assert.deepEqual(panel.calls, []);
    assert.deepEqual((await panel.request("file.get", { path: "/system/example" })).result, new Uint8Array([1, 2]));
    assert.deepEqual(panel.calls, ["read:/system/example"]);
    assert.match(String((await oversized.request("file.get", { path: "/data/x" })).error), /size limit/);
    assert.match(String((await failed.request("file.get", { path: "/data/x" })).error), /device read failed/);
  } finally {
    for (const f of [panel, oversized, failed]) { await f.host.close(); f.port.close(); }
  }
});

test("video opened after panel teardown is immediately released", async () => {
  let resolveOpen!: (video: PanelVideo) => void;
  let opened!: () => void;
  const started = new Promise<void>((resolve) => { opened = resolve; });
  const f = fixture(() => {
    opened();
    return new Promise((resolve) => { resolveOpen = resolve; });
  });

  let closed!: () => void;
  const released = new Promise<void>((resolve) => { closed = resolve; });
  try {
    f.port.postMessage({ version: 1, id: 100, method: "video.open", params: {} });
    await started;
    let finished = false;
    const closing = f.host.close().then(() => { finished = true; });
    let finishedAgain = false;
    const closingAgain = f.host.close().then(() => { finishedAgain = true; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(finished, false);
    assert.equal(finishedAgain, false);
    resolveOpen({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => { closed(); } });
    await released;
    await closing;
    await closingAgain;
  } finally { await f.host.close(); f.port.close(); }
});

test("video close waits for a pending open and releases its claim", async () => {
  let resolveOpen!: (video: PanelVideo) => void;
  let opened!: () => void;
  const started = new Promise<void>((resolve) => { opened = resolve; });
  let count = 0;
  const f = fixture(() => {
    if (count++) return Promise.resolve({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => {} });
    opened();
    return new Promise((resolve) => { resolveOpen = resolve; });
  });
  let released = false;
  try {
    const opening = f.request("video.open");
    await started;
    let finished = false;
    const closing = f.request("video.close").then((response) => { finished = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(finished, false);
    resolveOpen({ send: async () => {}, recv: async () => new Uint8Array(), close: async () => { released = true; } });
    assert.equal((await opening).ok, false);
    assert.equal((await closing).ok, true);
    assert.equal(released, true);
    assert.equal((await f.request("video.open")).ok, true);
    assert.equal((await f.request("video.close")).ok, true);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel close notification releases video", async () => {
  let closed!: () => void;
  const released = new Promise<void>((resolve) => { closed = resolve; });
  const f = fixture(async () => ({
    send: async () => {}, recv: async () => new Uint8Array(), close: async () => { closed(); },
  }));
  try {
    assert.equal((await f.request("video.open")).ok, true);
    f.port.postMessage({ version: 1, id: 100, method: "panel.close", params: {} });
    await released;
  } finally { await f.host.close(); f.port.close(); }
});

test("panel operations are scoped to declared settings and slots", async () => {
  const f = fixture();
  try {
    assert.deepEqual((await f.request("config.get")).result, { value: "saved" });
    assert.equal((await f.request("config.set", { values: { other: "x" } })).ok, false);
    assert.equal((await f.request("config.set", { values: { value: "new" } })).ok, true);
    assert.equal((await f.request("data.set", { slot: "image", bytes: new Uint8Array(1025) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "../other", bytes: new Uint8Array(1) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "image", bytes: new Uint8Array(1024) })).ok, true);
    assert.equal((await f.request("data.set", { slot: "small", bytes: new Uint8Array(513) })).ok, false);
    assert.equal((await f.request("data.set", { slot: "small", bytes: new Uint8Array(512) })).ok, true);
    assert.equal((await f.request("launch", { index: 1, args: [] })).ok, false);
    assert.equal((await f.request("launch", { index: 0, args: [] })).ok, true);
    assert.equal((await f.request("restart.request")).result, false);
    assert.deepEqual(f.calls, ["config:new", "write:image", "write:small", "launch:0:", "restart"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel assets use indexed installed paths, including flattened source globs", () => {
  const entry = { path: "mods/alpha/assets/foo.dpf", size: 1, sha256: "0".repeat(64),
    mode: "0644" as const, label: "file" as const };
  assert.equal(installedPanelAsset("alpha", [entry], "assets/foo.dpf"), entry);
  for (const path of ["assets/subdir/foo.dpf", "../secret", "assets/../foo.dpf", "/assets/foo.dpf", "assets/other.dpf"])
    assert.equal(installedPanelAsset("alpha", [entry], path), undefined, path);
  assert.equal(installedPanelAsset("beta", [entry], "assets/foo.dpf"), undefined);
  assert.equal(installedPanelAsset("alpha", [{ ...entry, label: "exec" }], "assets/foo.dpf"), undefined);
});

test("video uses one bounded read and closes on panel teardown", async () => {
  const f = fixture();
  try {
    assert.equal((await f.request("launch", { index: 0, args: ["-1"] })).ok, true);
    assert.equal((await f.request("video.open")).ok, true);
    assert.equal((await f.request("video.open")).ok, false);
    assert.equal((await f.request("video.send", { bytes: new Uint8Array(4 * 1024 * 1024 + 1) })).ok, false);
    const read = f.request("video.recv");
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await f.request("video.recv")).ok, false);
    f.releaseRead();
    assert.deepEqual((await read).result, new Uint8Array([7]));
    await f.host.close();
    assert.deepEqual(f.calls, ["launch:0:-1", "close"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("panel close notification invokes onclose callback", async () => {
  let closed = 0;
  let resolved!: () => void;
  const done = new Promise<void>((resolve) => { resolved = resolve; });
  const f = fixture(undefined, undefined, undefined, false, () => { closed++; resolved(); });
  try {
    f.port.postMessage({ version: 1, id: 100, method: "panel.close", params: {} });
    await done;
    assert.equal(closed, 1);
  } finally { await f.host.close(); f.port.close(); }
});

const encoder = { codec: "avc1.640028", bitrate: 20_000_000, framerate: 60, bitrateMode: "constant", hardwareAcceleration: "prefer-hardware" };
const captureRequest = { surface: "window", width: 1920, height: 1080, fps: 60, gop: 600, encoders: [encoder] };

test("capture requests are checked field by field", () => {
  const ok = captureOptions({ ...captureRequest, extra: 1, encoders: [{ ...encoder, scalabilityMode: "L1T3" }] });
  assert.deepEqual(ok, captureRequest, "unknown fields are dropped");
  for (const bad of [
    { surface: "camera" }, { width: 1921 }, { height: 4320 }, { fps: 0 }, { gop: 0.5 }, { encoders: [] },
    { encoders: Array(17).fill(encoder) }, { encoders: [{ ...encoder, codec: "vp8" }] },
    { encoders: [{ ...encoder, bitrate: 1e12 }] }, { encoders: [{ ...encoder, hardwareAcceleration: "gpu" }] },
  ]) assert.throws(() => captureOptions({ ...captureRequest, ...bad }), JSON.stringify(bad));
});

test("a source is fitted inside the goggles' frame with its aspect kept, and not scaled at that size", () => {
  assert.deepEqual(fit(1920, 1080, 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 });
  assert.deepEqual(fit(2560, 1440, 1920, 1080), { x: 0, y: 0, w: 1920, h: 1080 });
  assert.deepEqual(fit(1440, 1080, 1920, 1080), { x: 240, y: 0, w: 1440, h: 1080 });
  assert.deepEqual(fit(3440, 1440, 1920, 1080), { x: 0, y: 138, w: 1920, h: 804 });
});

function fakeCapture(log: string[]): PanelCapture {
  let n = 0;
  return {
    info: { encoder: 0, failures: [], codec: "avc1.640028", width: 1920, height: 1080 },
    read: async () => ({ key: n++ === 0, bytes: new Uint8Array([n]) }),
    key: () => { log.push("key"); },
    stats: () => ({ captureFps: 60, trackFps: 60, source: "1920x1080", encDropped: 0, encodeP50: 2 }),
    close: async () => { log.push("close"); },
  };
}

test("capture runs one at a time, moves chunks to the panel and stops with the panel", async () => {
  const log: string[] = [];
  const f = fixture(undefined, undefined, undefined, false, undefined, async (o) => { log.push(`start:${o.surface}`); return fakeCapture(log); });
  try {
    assert.equal((await f.request("capture.read")).ok, false, "nothing to read before start");
    assert.equal((await f.request("capture.start", { ...captureRequest, fps: 1000 })).ok, false);
    const started = await f.request("capture.start", captureRequest);
    assert.equal(started.ok, true);
    assert.deepEqual((started.result as { codec: string }).codec, "avc1.640028");
    assert.equal((await f.request("capture.start", captureRequest)).ok, false, "one capture at a time");
    assert.deepEqual((await f.request("capture.read")).result, { key: true, bytes: new Uint8Array([1]) });
    assert.deepEqual((await f.request("capture.read")).result, { key: false, bytes: new Uint8Array([2]) });
    assert.equal((await f.request("capture.key")).ok, true);
    assert.equal(((await f.request("capture.stats")).result as { source: string }).source, "1920x1080");
    assert.equal((await f.request("capture.stop")).ok, true);
    assert.equal((await f.request("capture.key")).ok, false, "stopped");
    assert.equal((await f.request("capture.start", captureRequest)).ok, true, "can start again");
    await f.host.close();
    assert.deepEqual(log, ["start:window", "key", "close", "start:window", "close"]);
  } finally { await f.host.close(); f.port.close(); }
});

test("a capture that finishes starting after the panel closed is stopped at once", async () => {
  const log: string[] = [];
  let finish!: (c: PanelCapture) => void;
  let begun!: () => void;
  const started = new Promise<void>((resolve) => { begun = resolve; });
  const f = fixture(undefined, undefined, undefined, false, undefined, () => {
    begun();
    return new Promise((resolve) => { finish = resolve; });
  });
  try {
    f.port.postMessage({ version: 1, id: 100, method: "capture.start", params: captureRequest });
    await started;
    const closing = f.host.close();
    finish(fakeCapture(log));
    await closing;
    assert.deepEqual(log, ["close"]);
  } finally { await f.host.close(); f.port.close(); }
});
