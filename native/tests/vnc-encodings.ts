// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localEncodings} from '../desktop/vnc-encodings.ts';
test('local VNC retains lossless rectangle updates and desktop capabilities', () => {
    const capabilities = [-223, -224, -239, -258, -308, -312, -313, 0x574d5664, 0xc0a1e5ce];
    const input = [1, 50, 7, -260, 16, 21, 5, 2, 6, 0, -26, -254, ...capabilities];
    const original = [...input];
    assert.deepEqual(localEncodings(input), [1, 7, 0, ...capabilities, -256]);
    assert.deepEqual(input, original);
});
test('every JPEG quality and compression setting is replaced, including after renegotiation', () => {
    for (let level = 0; level <= 9; level++) {
        const result = localEncodings([1, 7, 0, -32 + level, -256 + level]);
        assert.deepEqual(result, [1, 7, 0, -256]);
        assert.deepEqual(localEncodings(result), result);
    }
});
