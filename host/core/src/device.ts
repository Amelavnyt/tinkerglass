// A connected goggle, as seen by host code. Two transports implement it:
// WebUSB + ya-webadb in the browser (host/web) and the adb binary in Node
// (host/cli). Everything above this file is transport-independent.

import type { FirmwareInfo } from "./contract.ts";

export interface ShellResult {
  out: string;
  code: number;
}

export interface Device {
  /** Short description for logs, e.g. "USB 1234ABCD" */
  readonly label: string;
  /** Run a command in the root shell. Never throws for a non-zero exit. */
  sh(cmd: string): Promise<ShellResult>;
  push(path: string, data: Uint8Array, mode?: number): Promise<void>;
  pull(path: string, max?: number): Promise<Uint8Array>;
  /** Recorded by selinux.ts `connected`; `permissive` absent (never connected) counts as true,
   *  false without `firmware` means not known (a reconnect that did not finish). */
  firmware?: FirmwareInfo;
  permissive?: boolean;
  /** the switch was not tried: the firmware matrix does not know this build (selinux.ts) */
  selinuxSkipped?: boolean;
  /** Re-open after the goggles re-enumerated (stopping the UI can do that). */
  reconnect?(): Promise<void>;
}

/** Single-quote a value for a POSIX shell. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Transports append this to every command to learn the exit code. */
export const RC_MARK = "__tg_rc=";
export const wrapRc = (cmd: string) => `${cmd}; echo "${RC_MARK}$?"`;
export function parseRc(raw: string): ShellResult {
  const i = raw.lastIndexOf(RC_MARK);
  if (i < 0) return { out: raw, code: -1 };
  const code = Number.parseInt(raw.slice(i + RC_MARK.length), 10);
  return { out: raw.slice(0, i).replace(/\r/g, ""), code: Number.isNaN(code) ? -1 : code };
}

/** Run and throw with the output when the exit code is not 0. */
export async function shOk(dev: Device, cmd: string): Promise<string> {
  const r = await dev.sh(cmd);
  if (r.code !== 0) throw new Error(`\`${cmd.slice(0, 80)}\` failed (${r.code}): ${r.out.trim().slice(-400)}`);
  return r.out;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry an operation across USB drops, reconnecting in between. */
export async function retrying<T>(dev: Device, fn: () => Promise<T>, tries = 6, log?: (s: string) => void): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      log?.(`connection lost (${e instanceof Error ? e.message : e}), reconnecting…`);
      await sleep(1500);
      try { await dev.reconnect?.(); } catch { /* next round */ }
    }
  }
  throw last;
}
