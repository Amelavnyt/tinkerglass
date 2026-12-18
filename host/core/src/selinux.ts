// SELinux for host connections: goggles that booted stock are made permissive once, when the ADB
// connection opens (docs/safety.md, I8). `setenforce 0` is not allowed there; toolya's method
// writes the enforce byte of the kernel's selinux_state through busybox devmem.
import { firmware, firmwareFromBuild, firmwareInfo, type FirmwareInfo } from "./contract.ts";
import type { Device } from "./device.ts";

export type SelinuxMode = "Enforcing" | "Permissive" | "unknown";

export async function selinuxMode(dev: Device): Promise<SelinuxMode> {
  // The ADB root shell (u:r:su:s0) may not read the mode while enforcing: both
  // getenforce and the sysfs file then say "Permission denied". A permissive
  // kernel denies nothing, so a denial itself means enforcing (seen on fw 01.00.1600).
  let denied = false;
  for (let i = 0; i < 3; i++) {
    const r = await dev.sh("getenforce 2>&1 || cat /sys/fs/selinux/enforce 2>&1");
    const t = r.out.trim();
    if (/^permissive$/i.test(t) || t === "0") return "Permissive";
    if (/^enforcing$/i.test(t) || t === "1") return "Enforcing";
    if (/permission denied/i.test(t)) denied = true;
  }
  return denied ? "Enforcing" : "unknown";
}

export function devmemScript(fw: FirmwareInfo): string {
  const addrs = fw.selinuxState.join(" ");
  return `for A in ${addrs}; do V=$(busybox devmem $A 32 2>/dev/null) || continue; ` +
    `case "$V" in ${firmware.selinux_signature.join("|")}) busybox devmem $(printf 0x%X $((A+${fw.selinuxEnforceOffset}))) 8 0x00; break;; esac; done`;
}

/** The one sentence for goggles that stayed enforcing: the warning when they connect and the
 *  error of every operation that needs permissive. `skipped`: the switch was not tried, the
 *  firmware matrix does not know this build (see `connected`). */
export const stayedEnforcing = (fw: FirmwareInfo | undefined, skipped = fw?.status === "unknown") => skipped
  ? `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} is not in tinkerglass's firmware list, so nothing was ` +
    "written to its kernel; status, logs and the shell work, installing and starting the mods don't (the web app asks " +
    "before it installs, starts or uninstalls; tg: set TG_UNTESTED_FIRMWARE=1)"
  : `SELinux stays enforcing: firmware ${fw?.version ?? "unknown"} has no known selinux_state address; ` +
    "status, logs and the shell work, installing and starting the mods don't";

/** Once per ADB connection: records the firmware and makes SELinux permissive until the next
 *  reboot; `dev.permissive` is false when the switch did not take. Both are set only once it
 *  finished, so a transport can mark the mode unknown (`permissive` false, no `firmware`).
 *
 *  The switch writes a byte of kernel memory where one of firmware.json's addresses holds the
 *  expected word. On a build the matrix does not know (a DJI update, say) that word can be
 *  something else's by chance, so there it is left for the user's yes to the untested firmware
 *  (`untested`, or `switchPermissive` afterwards); `dev.selinuxSkipped` says so. */
export async function connected(dev: Device, opts: { untested?: boolean } = {}): Promise<void> {
  const fw = firmwareInfo(firmwareFromBuild((await dev.sh("getprop ro.dji.build.version")).out.trim()));
  let permissive = (await selinuxMode(dev)) === "Permissive";
  const skip = !permissive && fw.status === "unknown" && !opts.untested;
  if (!permissive && !skip) {
    await dev.sh(devmemScript(fw));
    permissive = (await settled(dev, "Permissive")) === "Permissive";
  }
  dev.firmware = fw;
  dev.selinuxSkipped = skip;
  dev.permissive = permissive;
}

/** The switch on goggles `connected` left alone (an untested build, after the user's yes):
 *  true when they are permissive now. */
export async function switchPermissive(dev: Device): Promise<boolean> {
  if (dev.permissive) return true;
  const fw = dev.firmware ?? firmwareInfo(null);
  await dev.sh(devmemScript(fw));
  dev.permissive = (await settled(dev, "Permissive")) === "Permissive";
  dev.selinuxSkipped = false;
  return dev.permissive;
}

/** Refuses on goggles that stayed enforcing (`su` may not `runcon` into the session's domain,
 *  remount /vendor or write /cache), and while the mode is unknown. */
export function requirePermissive(dev: Device): void {
  if (dev.permissive !== false) return;
  throw new Error(dev.firmware ? stayedEnforcing(dev.firmware, !!dev.selinuxSkipped)
    : "the SELinux mode is not known: the ADB connection did not finish opening; reconnect");
}

/** The mode after a switch. Right after it the shell's answers can get lost for a few seconds
 * (the ADB shell's writes to adbd's socket were refused under enforcing), so
 * look again before giving up. */
async function settled(dev: Device, want: SelinuxMode): Promise<SelinuxMode> {
  let mode: SelinuxMode = "unknown";
  for (let i = 0; i < 30; i++) {
    mode = await selinuxMode(dev).catch(() => "unknown" as const);
    if (mode === want) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return mode;
}
