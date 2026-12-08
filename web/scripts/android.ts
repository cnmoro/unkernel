// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "vite";
// @ts-expect-error The build-time wasm metadata reader is plain JavaScript.
import { kernelInfo } from "../../kernel/tools/bundle.mjs";
import { distroReply } from "../server/range.ts";

export function androidPlugin(output: () => { publicDir: string } | undefined): Plugin[] {
	const root = path.resolve(import.meta.dirname, "../..");
	const build = path.resolve(process.env.KW_ANDROID_BUILD ?? path.join(root, "vendor/android-build"));
	const kernel = process.env.KW_ANDROID_KERNEL ?? path.join(build, "bundle/unkernel.wasm");
	const image = process.env.KW_ANDROID_DISTRO ?? path.join(build, "android/android.erofs");
	const gl = process.env.KW_ANDROID_GL ?? path.join(build, "gl-wasm");
	let manifest: object | null = null;
	const files = new Map<string, { file: string; size: number; hash: string }>();
	return [{
		name: "unkernel:android",
		async config() {
			if (process.env.KW_ANDROID === "0") return;
			const requested = process.env.KW_ANDROID === "1" || !!process.env.KW_ANDROID_BUILD || !!process.env.KW_ANDROID_KERNEL || !!process.env.KW_ANDROID_DISTRO || !!process.env.KW_ANDROID_GL;
			if (!requested && !existsSync(kernel)) return;
			const inputs = [kernel, image, path.join(gl, "virgl.mjs"), path.join(gl, "virgl.wasm")];
			for (const f of inputs) if (!existsSync(f)) throw new Error(`Missing Android asset ${f}. Run android/build.sh; Android must ship its own kernel, image and renderer.`);
			const hashes: string[] = [];
			for (const f of inputs) {
				const hash = createHash("sha256");
				for await (const chunk of createReadStream(f)) hash.update(chunk);
				hashes.push(hash.digest("hex"));
			}
			const id = createHash("sha256").update(hashes.join(":")).digest("hex").slice(0, 16);
			const urls = [`/android-assets/${id}/unkernel.wasm`, `/distros/android-${hashes[1]!.slice(0, 16)}.erofs`, `/android-assets/${id}/virgl.mjs`, `/android-assets/${id}/virgl.wasm`];
			for (let i = 0; i < inputs.length; i++) files.set(urls[i]!, { file: inputs[i]!, size: (await stat(inputs[i]!)).size, hash: hashes[i]! });
			const wasm = await readFile(kernel);
			if (!wasm.subarray(0, 4).equals(Buffer.from([0, 97, 115, 109]))) throw new Error("Android kernel is not WebAssembly");
			const header = await readFile(path.join(root, "android/runtime/include/kw_emu.h"), "utf8");
			const abi = Number(header.match(/^#define KW_ABI_VERSION (\d+)$/m)?.[1]);
			if (kernelInfo(wasm).abi !== abi) throw new Error(`Android requires its own ABI ${abi} kernel; the Debian kernel cannot boot this runtime.`);
			manifest = { kernel: urls[0], image: urls[1], gl: urls[2], imageSha256: hashes[1], id };
		},
		resolveId(id) { return id === "virtual:unkernel-android" ? "\0virtual:unkernel-android" : null; },
		load(id) { return id === "\0virtual:unkernel-android" ? `export const androidAssets = ${JSON.stringify(manifest)};` : null; },
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const item = files.get((req.url ?? "").split("?")[0]!);
				if (!item) return next();
				const reply = distroReply(item.file, `android-${item.hash.slice(0, 16)}.erofs`, req.method ?? "GET", (h) => typeof req.headers[h] === "string" ? req.headers[h] : undefined);
				res.writeHead(reply.status, { ...reply.headers, "content-type": item.file.endsWith(".mjs") ? "text/javascript" : item.file.endsWith(".wasm") ? "application/wasm" : "application/octet-stream" });
				if (!reply.body || typeof reply.body === "string") return res.end(reply.body);
				createReadStream(item.file, { start: reply.body.start, end: reply.body.end }).pipe(res);
			});
		},
	}, {
		name: "unkernel:android-assets",
		enforce: "post",
		buildApp: {
			order: "post",
			async handler() {
				const out = output();
				if (!manifest) return;
				if (!out) throw new Error("Nitro gave no output directory for Android assets");
				for (const [url, item] of files) {
					const to = path.join(out.publicDir, url.slice(1));
					await mkdir(path.dirname(to), { recursive: true });
					await copyFile(item.file, to);
				}
				console.log("[android] copied Android kernel, image and renderer into production output");
			},
		},
	}];
}
