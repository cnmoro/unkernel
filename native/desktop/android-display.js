// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// RGBA and PCM supplied by the native process; the renderer runs no guest CPU.
const api = window.nativeLinux;
const screen = document.getElementById('android-canvas');
let hasDisplay = false;
api.on('android-frame', frame => {
    try {
        if (screen.width !== frame.width || screen.height !== frame.height) {screen.width = frame.width; screen.height = frame.height;}
        if (!hasDisplay) {
            const colors = new Set();
            for (let i = 0; i < frame.rgba.length; i += 64) colors.add((frame.rgba[i] << 16) | (frame.rgba[i + 1] << 8) | frame.rgba[i + 2]);
            if (colors.size > 32) {hasDisplay = true; document.getElementById('status').textContent = 'Android desktop';}
        }
        screen.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(frame.rgba), frame.width, frame.height), 0, 0);
    } finally {api.frameAck();}
});
let audio, nextAudio = 0;
const sources = new Set();
export function openAudio() {hasDisplay = false; audio ??= new AudioContext(); void audio.resume().catch(console.error);}
export function stopAudio() {for (const source of sources) source.stop(); sources.clear(); nextAudio = 0;}
api.on('android-audio', chunk => {
    try {
        if (chunk.event === 0 || chunk.event === 2 || (chunk.event === 4 && chunk.rate !== 1)) {stopAudio(); return;}
        if (chunk.event !== 5 || !audio || audio.state !== 'running' || nextAudio > audio.currentTime + 0.3) return;
        const bytes = new Uint8Array(chunk.data), sampleBytes = chunk.format === 2 ? 2 : 1;
        const frames = bytes.length / (sampleBytes * chunk.channels); if (!frames) return;
        const buffer = audio.createBuffer(chunk.channels, frames, chunk.rate), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let channel = 0; channel < chunk.channels; channel++) {
            const samples = buffer.getChannelData(channel);
            for (let i = 0; i < frames; i++) {const offset = (i * chunk.channels + channel) * sampleBytes; samples[i] = sampleBytes === 2 ? view.getInt16(offset, true) / 32768 : (bytes[offset] - 128) / 128;}
        }
        const source = audio.createBufferSource(); source.buffer = buffer; source.connect(audio.destination);
        sources.add(source); source.onended = () => {sources.delete(source); source.disconnect();};
        nextAudio = Math.max(nextAudio, audio.currentTime + 0.015); source.start(nextAudio); nextAudio += buffer.duration;
    } catch (error) {console.error(error);} finally {if (chunk.event === 5) api.audioAck();}
});
const keys = new Set(); let pointerDown = false;
const keyCodes = {Escape:1, Backspace:14, Tab:15, Enter:28, ControlLeft:29, ControlRight:97, ShiftLeft:42, ShiftRight:54, AltLeft:56, AltRight:100, Space:57, MetaLeft:125, MetaRight:126, ArrowUp:103, ArrowLeft:105, ArrowRight:106, ArrowDown:108, Home:102, End:107, Delete:111, Minus:12, Equal:13, BracketLeft:26, BracketRight:27, Semicolon:39, Quote:40, Backquote:41, Backslash:43, Comma:51, Period:52, Slash:53};
'QWERTYUIOP'.split('').forEach((key, i) => keyCodes[`Key${key}`] = 16 + i);
'ASDFGHJKL'.split('').forEach((key, i) => keyCodes[`Key${key}`] = 30 + i);
'ZXCVBNM'.split('').forEach((key, i) => keyCodes[`Key${key}`] = 44 + i);
'1234567890'.split('').forEach((key, i) => keyCodes[`Digit${key}`] = 2 + i);
function keyEvent(code, value) {api.input([{device:0,type:1,code,value},{device:0,type:0,code:0,value:0}]);}
export function releaseAndroidInput() {
    for (const code of keys) keyEvent(code, 0); keys.clear();
    if (pointerDown) {api.input([{device:2,type:1,code:272,value:0},{device:2,type:0,code:0,value:0}]); pointerDown = false;}
}
screen.onkeydown = event => {const code = keyCodes[event.code]; if (!code) return; event.preventDefault(); if (!keys.has(code)) {keys.add(code); keyEvent(code, 1);}};
screen.onkeyup = event => {const code = keyCodes[event.code]; if (!code) return; event.preventDefault(); if (keys.delete(code)) keyEvent(code, 0);};
screen.onblur = releaseAndroidInput; window.addEventListener('blur', releaseAndroidInput);
function pointer(event, pressed) {
    const box = screen.getBoundingClientRect(), scale = Math.min(box.width / screen.width, box.height / screen.height);
    const x = (event.clientX - box.left - (box.width - screen.width * scale) / 2) / (screen.width * scale);
    const y = (event.clientY - box.top - (box.height - screen.height * scale) / 2) / (screen.height * scale);
    api.input([{device:2,type:3,code:0,value:Math.round(Math.max(0, Math.min(1, x)) * 32767)}, {device:2,type:3,code:1,value:Math.round(Math.max(0, Math.min(1, y)) * 32767)}, {device:2,type:1,code:272,value:pressed ? 1 : 0}, {device:2,type:0,code:0,value:0}]);
}
screen.onpointerdown = event => {if (event.button !== 0) return; event.preventDefault(); screen.focus(); screen.setPointerCapture(event.pointerId); pointerDown = true; pointer(event, true);};
screen.onpointermove = event => {if (pointerDown) pointer(event, true);};
screen.onpointerup = event => {if (pointerDown) {pointer(event, false); pointerDown = false;}};
screen.onpointercancel = releaseAndroidInput;
for (const [id, code] of [['android-back',4],['android-home',3],['android-apps',187]]) document.getElementById(id).onclick = () => {void api.androidAction(code).catch(console.error);};
