// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// noVNC ignores KeyboardEvent.key="Dead". US International on macOS sends
// that event for Shift+Backquote; let the guest's input method compose it.
export function installMacDeadTilde(target, sendKey) {
    let captured = false;
    const down = event => {
        if (event.key !== 'Dead' || event.code !== 'Backquote' || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
        event.preventDefault(); event.stopImmediatePropagation();
        captured = true;
        // No physical scancode: this is the dead-tilde keysym, not the guest
        // keyboard layout's interpretation of the Backquote position.
        sendKey(0xfe53, '');
    };
    const up = event => {
        if (!captured || event.code !== 'Backquote') return;
        event.preventDefault(); event.stopImmediatePropagation(); captured = false;
    };
    const blur = () => {captured = false;};
    target.addEventListener('keydown', down, true);
    target.addEventListener('keyup', up, true);
    target.addEventListener('blur', blur, true);
    return () => {
        target.removeEventListener('keydown', down, true);
        target.removeEventListener('keyup', up, true);
        target.removeEventListener('blur', blur, true);
    };
}
