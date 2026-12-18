import device from "../../contract/device.json" with { type: "json" };

export interface PanelManifest {
  id: string;
  name: string;
  version: string;
  config?: Record<string, { type: string; label: string; default: unknown; options?: string[]; help?: string }>;
  data?: Record<string, { label: string; accept: string; max_kb: number }>;
}

export interface PanelClient {
  manifest: PanelManifest;
  asset(path: string): Promise<Uint8Array>;
  status(): Promise<{ installed: boolean; version: string; running: boolean }>;
  getConfig(): Promise<Record<string, string>>;
  setConfig(values: Record<string, string>): Promise<void>;
  readData(slot: string): Promise<Uint8Array | null>;
  writeData(slot: string, bytes: Uint8Array): Promise<void>;
  removeData(slot: string): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  getPreference(key: string): Promise<string | null>;
  setPreference(key: string, value: string): Promise<void>;
  restart(): Promise<void>;
  requestRestart(): Promise<boolean>;
  launch(index: number, args?: string[]): Promise<void>;
  video: {
    open(): Promise<void>;
    send(bytes: Uint8Array): Promise<void>;
    recv(): Promise<Uint8Array>;
    close(): Promise<void>;
  };
  /** Screen capture run by the app page (browsers refuse it in the panel's sandbox): the user
   *  picks a screen, window or tab; frames are scaled to fit width×height (black bars, aspect
   *  kept; a source of exactly that size is not scaled) and encoded with the first of
   *  `encoders` that starts. Call `start` straight from a click: the share picker needs it. */
  capture: {
    start(options: CaptureOptions): Promise<CaptureStarted>;
    /** The next encoded chunk (Annex-B); frames are encoded only once reading has begun. Rejects when the capture ends. */
    read(): Promise<{ key: boolean; bytes: Uint8Array }>;
    /** Encode the next frame as a keyframe (the last one again if the screen is still). */
    key(): Promise<void>;
    /** Counters since the previous call. */
    stats(): Promise<CaptureStats>;
    stop(): Promise<void>;
  };
  close(): void;
}

export interface CaptureEncoder {
  codec: string;              // avc1.* or hvc1.*
  bitrate: number;
  framerate: number;          // rate-control hint
  bitrateMode: "constant" | "variable";
  hardwareAcceleration: "prefer-hardware" | "prefer-software" | "no-preference";
}
export interface CaptureOptions {
  surface: "monitor" | "window" | "browser";   // what the picker offers first
  width: number; height: number; fps: number;
  gop: number;                // frames between periodic keyframes
  encoders: CaptureEncoder[];
}
export interface CaptureStarted { encoder: number; failures: string[]; codec: string; width: number; height: number }
export interface CaptureStats { captureFps: number; trackFps: number | null; source: string; encDropped: number; encodeP50: number }

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Connect from the panel's sandbox; the host validates requests. */
export function connectPanel(): Promise<PanelClient> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("message", init);
      reject(new Error("panel host did not connect"));
    }, 15_000);
    function init(event: MessageEvent<unknown>) {
      if (event.source !== window.parent || !record(event.data) ||
          event.data.type !== "tinkerglass-panel" || event.data.version !== 1 ||
          !record(event.data.manifest) || event.ports.length !== 1) return;
      const m = event.data.manifest;
      if (typeof m.id !== "string" || typeof m.name !== "string" || typeof m.version !== "string") {
        clearTimeout(timer);
        window.removeEventListener("message", init);
        reject(new Error("invalid panel manifest"));
        return;
      }
      const manifest: PanelManifest = { id: m.id, name: m.name, version: m.version };
      if (record(m.config)) {
        manifest.config = {};
        for (const [key, field] of Object.entries(m.config)) {
          if (!record(field) || typeof field.type !== "string" || typeof field.label !== "string") continue;
          const options = Array.isArray(field.options) && field.options.every((option) => typeof option === "string")
            ? field.options : undefined;
          manifest.config[key] = {
            type: field.type, label: field.label, default: field.default, options,
            ...(typeof field.help === "string" ? { help: field.help } : {}),
          };
        }
      }
      if (record(m.data)) {
        manifest.data = {};
        for (const [key, slot] of Object.entries(m.data)) {
          if (record(slot) && typeof slot.label === "string" && typeof slot.accept === "string" && typeof slot.max_kb === "number")
            manifest.data[key] = { label: slot.label, accept: slot.accept, max_kb: slot.max_kb };
        }
      }
      clearTimeout(timer);
      window.removeEventListener("message", init);
      const port = event.ports[0];
      let next = 1, closed = false;
      const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
      const close = () => {
        if (closed) return;
        closed = true;
        try { port.postMessage({ version: 1, id: next++, method: "panel.close", params: {} }); }
        catch (error) { console.error("panel close notification failed", error); }
        port.close();
        window.removeEventListener("pagehide", close);
        for (const request of pending.values()) request.reject(new Error("panel connection closed"));
        pending.clear();
      };
      port.onmessageerror = close;
      port.onmessage = (reply: MessageEvent<unknown>) => {
        const data = reply.data;
        if (!record(data) || data.version !== 1 || typeof data.id !== "number") return;
        const request = pending.get(data.id);
        if (!request) return;
        pending.delete(data.id);
        if (data.ok === true) request.resolve(data.result);
        else request.reject(new Error(typeof data.error === "string" ? data.error : "panel request failed"));
      };
      port.start();
      window.addEventListener("pagehide", close, { once: true });
      const request = (method: string, params: Record<string, unknown> = {}, transfer: Transferable[] = []): Promise<unknown> => {
        if (closed) return Promise.reject(new Error("panel connection closed"));
        if (pending.size >= 8) return Promise.reject(new Error("too many pending panel requests"));
        const id = next++;
        return new Promise((ok, fail) => {
          pending.set(id, { resolve: ok, reject: fail });
          try { port.postMessage({ version: 1, id, method, params }, transfer); }
          catch (error) { pending.delete(id); fail(error); }
        });
      };
      const bytes = async (method: string, params: Record<string, unknown> = {}): Promise<Uint8Array> => {
        const value = await request(method, params);
        if (!(value instanceof Uint8Array)) throw new Error("invalid panel byte response");
        return value;
      };
      const done = async (method: string, params: Record<string, unknown> = {}, transfer: Transferable[] = []) => {
        await request(method, params, transfer);
      };
      const sendBytes = (method: string, data: Uint8Array, params: Record<string, unknown> = {}) => {
        const copy = new Uint8Array(data);
        return done(method, { ...params, bytes: copy }, [copy.buffer]);
      };
      resolve({
        manifest,
        asset: (path) => bytes("asset.get", { path }),
        status: async () => {
          const value = await request("status.get");
          if (!record(value) || typeof value.installed !== "boolean" ||
              typeof value.version !== "string" || typeof value.running !== "boolean")
            throw new Error("invalid panel status response");
          return { installed: value.installed, version: value.version, running: value.running };
        },
        getConfig: async () => {
          const value = await request("config.get");
          if (!record(value) || Object.values(value).some((item) => typeof item !== "string"))
            throw new Error("invalid panel config response");
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]));
        },
        setConfig: (values) => done("config.set", { values }),
        readData: async (slot) => {
          const value = await request("data.get", { slot });
          if (value !== null && !(value instanceof Uint8Array)) throw new Error("invalid panel data response");
          return value;
        },
        writeData: (slot, data) => sendBytes("data.set", data, { slot }),
        removeData: (slot) => done("data.remove", { slot }),
        readFile: (path) => bytes("file.get", { path }),
        getPreference: async (key) => {
          const value = await request("preference.get", { key });
          if (value !== null && typeof value !== "string") throw new Error("invalid panel preference response");
          return value;
        },
        setPreference: (key, value) => done("preference.set", { key, value }),
        restart: () => done("restart.request"),
        requestRestart: async () => {
          const value = await request("restart.request");
          if (typeof value !== "boolean") throw new Error("app does not report restart confirmation; update the app");
          return value;
        },
        launch: (index, args = []) => done("launch", { index, args }),
        video: {
          open: () => done("video.open"),
          send: (data) => sendBytes("video.send", data),
          recv: () => bytes("video.recv"),
          close: () => done("video.close"),
        },
        capture: {
          start: async (options) => {
            const value = await request("capture.start", { ...options, encoders: options.encoders.map((e) => ({ ...e })) })
              .catch((e: unknown) => {
                if (e instanceof Error && e.message === "unknown panel operation")
                  throw new Error("this version of the tinkerglass app can't share the screen with a panel; update the app");
                throw e;
              });
            if (!record(value) || typeof value.encoder !== "number" || !Array.isArray(value.failures) ||
                typeof value.codec !== "string" || typeof value.width !== "number" || typeof value.height !== "number")
              throw new Error("invalid capture response");
            return { encoder: value.encoder, failures: value.failures.map(String), codec: value.codec, width: value.width, height: value.height };
          },
          read: async () => {
            const value = await request("capture.read");
            if (!record(value) || typeof value.key !== "boolean" || !(value.bytes instanceof Uint8Array))
              throw new Error("invalid capture chunk");
            return { key: value.key, bytes: value.bytes };
          },
          key: () => done("capture.key"),
          stats: async () => {
            const v = await request("capture.stats");
            if (!record(v) || typeof v.captureFps !== "number" || typeof v.source !== "string" ||
                typeof v.encDropped !== "number" || typeof v.encodeP50 !== "number" ||
                (v.trackFps !== null && typeof v.trackFps !== "number"))
              throw new Error("invalid capture stats");
            return { captureFps: v.captureFps, trackFps: v.trackFps, source: v.source, encDropped: v.encDropped, encodeP50: v.encodeP50 };
          },
          stop: () => done("capture.stop"),
        },
        close,
      });
    }
    window.addEventListener("message", init);
  });
}
export const panelLimits = {
  screencastRecordBytes: device.limits.screencast_record_max,
  liveviewFirstFrameMs: device.liveview_clean.first_frame_ms,
};
export const panelPaths = {
  stockBackground: device.paths.stock_background,
};
