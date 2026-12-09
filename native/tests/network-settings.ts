// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {selectedTap} from '../desktop/network.ts';
test('NAT remains default; bridge requires a supported runtime and a device GUID', () => {
    const guid = '{01234567-89ab-cdef-0123-456789ABCDEF}';
    assert.equal(selectedTap(undefined, undefined, false), undefined);
    assert.equal(selectedTap('nat', guid, true), undefined);
    assert.equal(selectedTap('tap', guid, true), guid);
    assert.throws(() => selectedTap('tap', guid, false), /unavailable/);
    for (const invalid of ['', 'Ethernet', '../file', guid + '\\other', null, {}, guid.slice(1, -1)])
        assert.throws(() => selectedTap('tap', invalid, true), /Select/);
    assert.throws(() => selectedTap('unknown', guid, true), /unavailable/);
});
