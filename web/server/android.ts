// SPDX-License-Identifier: MIT
// Copyright (C) 2026 unkernel contributors
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { defineHandler } from "nitro";
import { distroReply } from "./range.ts";

export default defineHandler((event) => {
	const name = event.url.pathname.slice("/android-assets/".length);
	const main = (globalThis as { __nitro_main__?: string }).__nitro_main__;
	const valid = /^[0-9a-f]{16}\/(?:unkernel\.wasm|virgl\.(?:mjs|wasm))$/.test(name);
	const file = main && valid ? fileURLToPath(new URL(`../public/android-assets/${name}`, main)) : null;
	const reply = distroReply(file, `android-${name.split("/")[0]}.erofs`, event.req.method, (h) => event.req.headers.get(h));
	if (reply.status === 200 || reply.status === 206) {
		reply.headers["content-type"] = name.endsWith(".mjs") ? "text/javascript" : "application/wasm";
		reply.headers["cache-control"] = "public, max-age=31536000, immutable";
	}
	const body = typeof reply.body === "string" ? reply.body : reply.body ? Readable.toWeb(createReadStream(reply.body.file, { start: reply.body.start, end: reply.body.end })) as ReadableStream<Uint8Array> : null;
	return new Response(body, { status: reply.status, headers: reply.headers });
});
