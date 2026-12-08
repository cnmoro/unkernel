// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { androidAssets } from "virtual:unkernel-android";
import { createKernelOn, type KernelHandle } from "@android-runtime/js/core/instance.ts";
import { webPlatform } from "@android-runtime/js/web/platform.ts";
import { createAudioOut } from "@android-runtime/js/web/audio.ts";
import { TouchScreen } from "@android-runtime/web/src/android-input.ts";
import { domCodeToLinux } from "@android-runtime/js/core/input.ts";
import { apkInstall } from "@android-runtime/web/src/android-apk.ts";
import { directoryPicker, sharedFolder } from "@android-runtime/web/fork-shared-folder.ts";
import { compactFolderDisk } from "@android-runtime/js/web/folder-disk.ts";
import type { Mount } from "@android-runtime/js/core/mounts.ts";
import { KW } from "../kw.ts";
import "./style.css";

const CMDLINE = "console=hvc0 rdinit=/init printk.devkmsg=on kwinput.touch=1 -- androidboot.hardware=virtio androidboot.selinux=permissive androidboot.verifiedbootstate=orange androidboot.lcd_density=240 androidboot.hwui_renderer=skiagl androidboot.nobootanim=1";
const absolute = (s: string) => new URL(s, location.href);

export async function startAndroid(): Promise<void> {
	const root = document.getElementById("root")!;
	root.innerHTML = `<div id="android-shell">
	<header><strong>Android</strong><span>LineageOS · <a href="https://github.com/cnmoro/unkernel" target="_blank" rel="noreferrer">cnmoro/unkernel</a></span><button id="android-home">Choose environment</button><button id="android-off" disabled>Power off</button></header>
	<div id="android-status" role="status">Checking browser graphics…</div>
	<div class="android-body"><main id="android-screen"><canvas id="android-canvas" width="720" height="1280" tabindex="0" aria-label="Android touchscreen"></canvas><nav><button id="android-back">Back</button><button id="android-home-key">Home</button><button id="android-recents">Recent apps</button></nav></main>
	<aside><label><input id="android-mute" type="checkbox"> Mute audio</label><span id="android-audio"></span><button id="android-apk" disabled>Install APK</button><input id="android-apk-file" type="file" accept=".apk" hidden>
	<p>ARM64 and architecture-independent APKs. Drop an APK on the screen to install.</p>
	<label><input id="android-writable" type="checkbox"> Allow guest changes to shared folders</label><button id="android-share" disabled>Share local folder</button><ul id="android-shares"></ul>
	<label>Wisp URL <input id="android-wisp" type="url" placeholder="wss://server/wisp/"></label><button id="android-network">Use on next boot</button><p>Network changes apply after power off and restart. <a href="https://github.com/cnmoro/unkernel/releases/tag/local-wisp-v1.0.0" target="_blank" rel="noreferrer">Download Local Wisp</a>, extract and launch it, then enter its ws:// or wss:// URL here. Keep it running.</p>
	<details><summary>Terminal</summary><form id="android-command"><input id="android-command-text" aria-label="Shell command" value="getprop sys.boot_completed"><button>Run</button></form><pre id="android-command-output"></pre></details>
	<details><summary>Graphics and boot diagnostics</summary><pre id="android-gpu"></pre><pre id="android-log"></pre></details>
	<p>Android port by <a href="https://github.com/Aditya1404Sal/wasmdroid" target="_blank" rel="noreferrer">Aditya Salunkhe</a>, on <a href="https://github.com/pithings/unkernel" target="_blank" rel="noreferrer">Pooya Parsa’s unkernel</a>.</p>
	<button id="android-compact" disabled>Compact saved disk</button><p id="android-storage"></p>
	</aside></div></div>`;
	const el = <T extends HTMLElement>(id: string) => document.getElementById(`android-${id}`) as T;
	const status = (message: string) => { el("status").textContent = message; };
	const log = (message: string) => {
		const pane = el("log"); pane.textContent = (pane.textContent + message + "\n").slice(-100000);
	};
	const fail = (error: unknown) => { const message = error instanceof Error ? error.message : String(error); log(message); status(message); };
	const audio = createAudioOut({ holdSeconds: 0, log, onChange: (state) => { el("audio").textContent = state === "waiting" ? "Tap the screen to enable sound" : `Audio: ${state}`; } });
	el<HTMLInputElement>("mute").onchange = (e) => { audio.muted = (e.target as HTMLInputElement).checked; };
	const canvas = el<HTMLCanvasElement>("canvas");
	let saveFailed = false, finishing = false;
	let vm: KernelHandle | undefined, running = false, release: (() => void) | undefined;
	const shares: Mount[] = [];
	const folder = KW.dataFolder;
	const stored = KW.config.data || !!folder;
	el("storage").textContent = folder ? `Saved in ${folder.name}/unkernel-data. Wait for Powered off before closing.` : stored ? "Saved in this browser. Choose a local folder at boot for portability." : "Temporary session. Changes disappear when this page closes.";
	const off = el<HTMLButtonElement>("off");
	const compact = el<HTMLButtonElement>("compact");
	const wisp = el<HTMLInputElement>("wisp");
	const configuredWisp = (KW.config.wisp ?? [...__KW_WISP__])[0];
	wisp.value = configuredWisp ? absolute(configuredWisp).href.replace(/^http/, "ws") : "";
	el("network").onclick = () => {
		try {
			const value = wisp.value.trim();
			if (value && !["ws:", "wss:"].includes(new URL(value).protocol)) throw new Error("Use a ws:// or wss:// Wisp URL");
			const next = new URL(location.href); next.searchParams.set("wisp", value || "0"); next.searchParams.set("view", "android");
			history.replaceState(null, "", next); status("Wisp setting saved in this page URL. Power off, then reload to use it.");
		} catch (e) { fail(e); }
	};
	el("home").onclick = () => {
		if (running || finishing) return status("Wait for Android to power off and finish saving before choosing another environment.");
		const url = new URL(location.href); url.searchParams.delete("view"); location.assign(url);
	};
	compact.onclick = async () => {
		if (!folder || running) return;
		compact.disabled = true;
		try { await compactFolderDisk(folder, true); status("Powered off. Saved disk compacted."); }
		catch (e) { fail(e); } finally { compact.disabled = false; }
	};
	const apk = apkInstall({ zone: el("screen"), input: el<HTMLInputElement>("apk-file"), status: (_, message) => status(message), log,
		setBusy: (busy, label) => { const button = el<HTMLButtonElement>("apk"); button.disabled = busy; button.textContent = label; } });
	el("apk").onclick = () => el<HTMLInputElement>("apk-file").click();
	el<HTMLFormElement>("command").onsubmit = async (event) => {
		event.preventDefault(); if (!vm) return;
		try { const result = await vm.exec("/system/bin/sh", ["-c", el<HTMLInputElement>("command-text").value], { timeout: 30000 }); el("command-output").textContent = result.stdout + result.stderr; }
		catch (e) { fail(e); }
	};
	el("share").onclick = async () => {
		try {
			const pick = directoryPicker(); if (!pick || !vm) throw new Error("Folder sharing requires a browser with the local directory picker.");
			const readOnly = !el<HTMLInputElement>("writable").checked;
			const handle = await pick({ mode: readOnly ? "read" : "readwrite", id: "android-share" });
			const path = `/mnt/folder${shares.length + 1}`;
			const mount = await vm.mount(path, sharedFolder(handle, readOnly), { readOnly, timeout: 120000 }); shares.push(mount);
			const row = document.createElement("li"); row.textContent = `${handle.name} → ${path} (${readOnly ? "read only" : "writable"}) `;
			const button = document.createElement("button"); button.textContent = "Unmount"; button.onclick = async () => { try { await mount.unmount(); row.remove(); } catch (e) { fail(e); } };
			row.append(button); el("shares").append(row);
			status(`Shared at ${path}. Android app access depends on that app's storage permissions and mount namespace.`);
		} catch (e) { if ((e as Error).name !== "AbortError") fail(e); }
	};
	off.onclick = async () => {
		if (!vm || !running) return;
		off.disabled = true; status("Shutting Android down and saving its disk…");
		try {
			await vm.exec("/system/bin/setprop", ["sys.powerctl", "shutdown"], { timeout: 15000 }).catch((e: unknown) => { log(String(e)); });
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([vm.exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Android has not powered off yet. Leave the page open and inspect the boot log.")), 90000); })]);
			} finally { clearTimeout(timer); }
		} catch (e) { fail(e); off.disabled = false; }
	};
	try {
		if (!androidAssets) throw new Error("Android assets are missing from this deployment. Build with KW_ANDROID=1 and the Android kernel, image and renderer.");
		if (!crossOriginIsolated) throw new Error("Android needs cross-origin isolation. The server must send COOP: same-origin and COEP: require-corp.");
		const probe = new OffscreenCanvas(1, 1).getContext("webgl2", { powerPreference: "high-performance", antialias: false });
		if (!probe) throw new Error("This browser did not provide WebGL2. Enable graphics acceleration and check chrome://gpu for the driver or browser block reason. This is not a GPU model check.");
		const dbg = probe.getExtension("WEBGL_debug_renderer_info");
		el("gpu").textContent = `Browser GPU: ${probe.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : probe.RENDERER)}\nWebGL: ${probe.getParameter(probe.VERSION)}. Cold boot with this device's capabilities; no foreign GPU snapshot.`;
		log(el("gpu").textContent!);
		probe.getExtension("WEBGL_lose_context")?.loseContext();
		if (stored && !folder) {
			if (!navigator.locks) throw new Error("Persistent Android sessions require Web Locks to prevent simultaneous writers.");
			const held = await new Promise<boolean>((resolve, reject) => {
				navigator.locks.request("cnmoro:android-data-v1", { ifAvailable: true }, (lock) => { resolve(!!lock); if (lock) return new Promise<void>((r) => { release = r; }); }).catch(reject);
			});
			if (!held) throw new Error("Android's saved disk is already open in another tab. Close that session first.");
		}
		const kernel = absolute(androidAssets.kernel), gl = absolute(androidAssets.gl);
		const servers = (KW.config.wisp ?? [...__KW_WISP__]).map((s) => absolute(s).href.replace(/^http/, "ws"));
		status("Booting Android. First boot may take several minutes; installed apps and data are preserved.");
		vm = await createKernelOn(webPlatform(kernel, { module: gl }), {
			kernel, worker: true, cpus: Math.min(4, navigator.hardwareConcurrency || 2), memoryMiB: KW.androidMemory ?? 3072, memoryFallbackMiB: [2048],
			cmdline: CMDLINE, vsock: true, sound: audio, gpu: true, gl: { module: gl, snapshots: false, forwarder: false },
			display: { width: 720, height: 1280, dpi: 240 },
			distro: { kind: "http", url: absolute(androidAssets.image).href, readOnly: true, sha256: androidAssets.imageSha256 },
			disks: [{ kind: "data", template: "bundled", name: stored ? "cnmoro-android" : `android-temp-${crypto.randomUUID()}`, version: "v1", mode: stored ? "persistent" : "snapshot", requirePersistence: stored, ...(folder ? { folder, folderSize: KW.folderSize } : {}) }],
			...(KW.config.net && servers.length ? { net: { kind: "net" as const, backend: { kind: "wisp" as const, servers } } } : {}),
			onDiskError: (_, e) => { saveFailed = true; fail(new Error(`Saving Android failed: ${String(e)}. Keep this page open.`)); },
			log, onOutput: (chunk) => log(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
			onProgress: (p) => log(`Boot: ${p.stage}`),
		});
		running = true; off.disabled = false;
		(globalThis as typeof globalThis & { androidVm?: KernelHandle }).androidVm = vm;
		const machine = vm;
		void machine.exited.then(async (result) => {
			running = false; audio.close(); release?.(); off.disabled = true; el<HTMLButtonElement>("share").disabled = true; el<HTMLButtonElement>("apk").disabled = true;
			if (saveFailed) return fail(new Error("Android stopped after a storage error. Some changes could not be saved. Keep a backup of the folder and inspect the diagnostics."));
			if (result.code !== 0 || result.kind === "trap" || result.kind === "fatal") return fail(new Error(`Android stopped unexpectedly: ${result.reason}. Completed disk writes remain saved.`));
			if (folder) {
				finishing = true; status("Compacting saved disk…");
				try { await compactFolderDisk(folder); } catch (e) { fail(e); return; } finally { finishing = false; }
				compact.disabled = false;
			}
			status("Powered off. It is safe to close this page.");
		});
		addEventListener("beforeunload", (e) => { if ((running || finishing) && stored) { e.preventDefault(); e.returnValue = ""; } });
		addEventListener("pagehide", () => { if (running) void machine.sync(); });
		document.addEventListener("visibilitychange", () => { if (document.hidden && running) void machine.sync(); });
		const ctx = canvas.getContext("2d")!;
		let force = true;
		const paint = () => { if (!running) return; if (machine.gl?.gpu?.drawFrame(ctx, force)) force = false; requestAnimationFrame(paint); }; paint();
		const tap = (key: number) => { machine.evdev?.key(key, true); machine.evdev?.key(key, false); };
		el("back").onclick = () => tap(158); el("home-key").onclick = () => tap(102); el("recents").onclick = () => tap(580);
		const touch = new TouchScreen({ tablet: (x, y) => machine.evdev?.moveTo(x, y), finger: (down) => machine.evdev?.tabletButton(0x110, down), back: () => tap(158) });
		const point = (e: MouseEvent) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
		canvas.onpointerdown = (e) => { canvas.focus(); canvas.setPointerCapture(e.pointerId); touch.input({ kind: e.button === 2 ? "context" : "down", ...point(e) }); };
		canvas.onpointermove = (e) => { if (e.buttons) touch.input({ kind: "move", ...point(e) }); };
		canvas.onpointerup = (e) => touch.input({ kind: "up", ...point(e) });
		canvas.onpointercancel = canvas.onlostpointercapture = () => touch.input({ kind: "cancel", x: 0, y: 0 });
		canvas.oncontextmenu = (e) => e.preventDefault();
		canvas.addEventListener("wheel", (e) => { e.preventDefault(); touch.input({ kind: "wheel", ...point(e), deltaY: e.deltaY }); }, { passive: false });
		for (const down of [true, false]) canvas.addEventListener(down ? "keydown" : "keyup", (e) => { const key = domCodeToLinux(e.code); if (key !== undefined) { e.preventDefault(); machine.evdev?.key(key, down); } });
		for (let attempt = 0; running; attempt++) {
			if (attempt === 120) status("Android is still starting. The readiness check is continuing; see the boot diagnostics for progress.");
			try {
				const result = await machine.exec("/system/bin/getprop", ["sys.boot_completed"], { timeout: 10000 });
				if (result.stdout.trim() === "1") {
					apk.ready(machine); el<HTMLButtonElement>("apk").disabled = false; el<HTMLButtonElement>("share").disabled = !directoryPicker();
					status("Android ready. Apps and settings save to the selected storage."); return;
				}
			} catch (e) { log(String(e)); }
			await new Promise((r) => setTimeout(r, 2000));
		}
	} catch (e) { if (vm) await vm.stop().catch(log); audio.close(); release?.(); fail(e); }
}
