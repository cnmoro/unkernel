// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// The guest CPU is emulated but the display transport is local. Keep Tight's
// fill/palette and CopyRect shortcuts without guest JPEG/zlib compression work.
export function localEncodings(encodings: readonly number[]): number[] {
    const expensive = [2, 5, 6, 16, -260, 21, 50]; // RRE, Hextile, Zlib, ZRLE, TightPNG, JPEG, H264
    return [...encodings.filter(n => !expensive.includes(n)
        && !(n >= -32 && n <= -23) // No JPEG quality hint: Tight stays lossless.
        && !(n >= -256 && n <= -247)), -256]; // Tight compression level 0.
}
