# Native desktop display performance

## Real XFCE interaction and remaining Windows report

The synthetic results below do not reproduce every Windows desktop. A report on
a Ryzen 9950X3D with four guest CPUs and 8 GiB RAM describes trails lasting seconds
at every resolution. Do not treat the older synthetic check as proof that this
report is fixed.

`native/desktop/interaction.cjs` drags a real GTK window managed by xfwm4 and
checks composited screenshots against the pre-window background. It does not
read back the VNC canvas: frequent `getImageData` calls can cause Chromium to
switch that canvas to software rendering and mask a GPU-path issue. On 2026-12-09,
four-CPU, 8 GiB runs on the Linux development machine cleared the sampled region
24 ms after release; the previously delivered Windows runtime under Wine cleared
it in 36 ms. Wine is not the user's Windows GPU/driver environment. These runs
did not reproduce the reported multi-second delay. Those early samples used
canvas readback; the screenshot-based check includes capture/decode overhead and
measured 218 ms on a subsequent Linux run. Its regression limit is 1,500 ms.
The user also reproduced the problem without persistent storage and with
Chromium GPU acceleration disabled.
The Windows timing preview did not fix that report. The user then isolated the
trails to xfdesktop: stopping it removed the trails, while enabling XFCE
compositing did not. Simple-background mode therefore omits xfdesktop in the
native service. This is a desktop-feature tradeoff, not a general CPU-speed fix.
The app still emulates the guest CPU; slow application startup requires separate
measurement and cannot be inferred from the repaint checks.

The interaction probe records whether a desktop manager owns the X11 selection
and counts visible noVNC canvas flips during dragging, without reading its pixels.
These are display-update counts, not guaranteed monitor-presented FPS. It
minimizes other application windows before taking the reference image so that a
terminal repaint cannot be mistaken for stale wallpaper.

The app offers outline dragging/resizing to avoid repainting the full window on
every mouse move. The interaction test checks that outline mode keeps the real
window in place until release, then verifies its final position and exposed
pixels. Windows scheduling uses a scoped 1 ms timer request and monotonic
high-resolution wait deadlines. Interactive Windows sessions poll the UI
channel at most every millisecond while idle; incoming vsock packets are not
part of the kernel atomic-wait wake set. `native/tests/timer-resolution.c` measures the
default versus active-VM delay instead of assuming Windows timer behavior.
On a Windows Server 2025 CI runner on 2026-12-09, 100 requested 1 ms waits
averaged 9.933 ms before initialization and 1.999 ms with the VM timer request.
This measures wake timing, not overall application speed.
Diagnostics exports include Chromium GPU feature status and basic GPU details.

The same interaction test checks immediate host-to-guest Unicode paste,
guest-to-host copy and clipboard opt-out using real Electron keyboard input and
a GTK entry. Native setup disables TigerVNC's PRIMARY synchronization so that
updating the clipboard does not deselect text just before a paste.

```sh
KW_NATIVE_RESOURCES="$PWD/vendor/build/native/resources" \
NATIVE_CPUS=4 INTERACTION_SETTLE_MS=30000 \
  xvfb-run -a node native/desktop/interaction.cjs
KW_NATIVE_RESOURCES="$PWD/vendor/build/native/resources" \
NATIVE_CPUS=4 INTERACTION_SETTLE_MS=30000 INTERACTION_OUTLINES=1 \
  xvfb-run -a node native/desktop/interaction.cjs
```

For a packaged app use `NATIVE_DESKTOP_EXE`; omit `xvfb-run -a` on Windows/macOS.
Guest CPU counts are capped by the runtime/runner's available CPU count.

## Earlier synthetic measurement

Measured on 2026-12-09 on an AMD Ryzen 7 3700X Linux host, with a 4 GiB
Debian guest, one virtual CPU and JIT disabled. These numbers describe this
workload, not general application speed or Windows gaming performance.

## Changes

- Disable Nagle buffering at both ends of the authenticated loopback packet
  bridge. Small input, repaint and credit messages no longer wait for a delayed
  TCP acknowledgment before the next queued packet can be transmitted.
- Negotiate lossless Tight at compression level zero, preserving CopyRect,
  cursor, resizing and clipboard capabilities. JPEG compression in the emulated
  guest is unnecessary for a display transported within the same PC.
- Record native compiler flags in packages and reject recorded low-optimization
  builds. The replacement Windows runtimes were compiled with `-O3 -DNDEBUG`.
  Three interleaved CPU-only benchmark runs under Wine did **not** establish a
  CPU-speed improvement over the previously delivered runtime. The display
  changes are the measured improvement; recompilation alone is not a remedy.

These changes affect the native desktop application. They do not change the
browser application's encoding preferences or the persistent disk format.

## Settled-session comparison

The test waits 120 seconds after boot, moves an X11 window 60 times over a
textured background with intentional 30 Hz pacing, and checks the pixels exposed
by movement. It reconnects VNC between rounds. The first cold sample is excluded;
the table contains medians of three interleaved samples per configuration.
The pointer is moved outside the sampled surface so it cannot contaminate the
pixel check.

| Measurement | Previous VNC preferences | Local lossless preferences |
| --- | ---: | ---: |
| Guest movement sequence | 3,861 ms | 2,207 ms |
| Observed first-to-last movement | 3,866 ms | 2,183 ms |
| Distinct movement updates observed, of 60 | 52 | 60 |
| Display bytes, including initial surface | 4,307,122 | 2,891,409 |

The sequence took **42.8% less time** in this test. Every lossless round had zero
mismatches across the sampled final surface. JPEG naturally changes colors, so
pixel differences in the previous configuration are not proof of stale windows.
The regression separately requires the final window position and exposed areas
to be correct in the shipped configuration, including after reconnection.

Raw guest timings (milliseconds): previous `3861, 3703, 3934`; local
`2207, 2207, 2181`. The cold previous sample was `3964` ms. Both configurations
used the new transport, isolating the encoding change. Tests launched while XFCE
was still starting varied considerably and are excluded from this comparison.
The 2-second intentional pacing means these results must not be presented as a
general FPS or CPU-throughput figure.

## Reproduction and regression checks

From the repository root, with the native runtime resources prepared as described
in [README.md](README.md):

```sh
node --test native/tests/vnc-encodings.ts native/tests/package-config.ts
python3 -m unittest discover -s native/tests -p test_bridge.py
node node_modules/typescript/bin/tsc -p native/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p native/desktop/tsconfig.json --noEmit

PAINT_SETTLE_MS=120000 PAINT_TEXTURE=1 \
PAINT_MODES=tight,local,tight,local,tight,local,tight \
KW_NATIVE_RESOURCES="$PWD/vendor/build/native/resources" \
  xvfb-run -a node native/desktop/performance.cjs

PAINT_TEXTURE=1 PAINT_MODES=default,default \
KW_NATIVE_RESOURCES="$PWD/vendor/build/native/resources" \
  xvfb-run -a node native/desktop/performance.cjs
```

`default` exercises the shipped negotiation without overriding the encodings.
The other modes exist only in the test. For packaged applications set
`NATIVE_DESKTOP_EXE` to the application executable instead of setting
`KW_NATIVE_RESOURCES`. On Windows/macOS omit `xvfb-run -a`. CI also runs
`native/desktop/test.cjs`, covering real XFCE drawing, resize, shared folders,
shutdown, reboot, persistence and disk growth.

The guest CPU remains emulated and XFCE/TigerVNC render in software. This does
not add GPU passthrough or hardware virtualization. Test the replacement package
with the same RAM/CPU/JIT settings and the same saved disk when comparing on a
particular Windows PC.

## Package validation

The full [native desktop CI matrix, run 48270773949](https://github.com/cnmoro/unkernel/actions/runs/48270773949)
passed on Linux x64, Windows x64 and macOS ARM64. Both packaged-app repaint
rounds on every platform had zero final pixel mismatches. The suite also passed
XFCE drawing, resizing, folder sharing, shutdown, reboot and disk growth.
These are correctness checks; their short settling period is not the timing
comparison above. The production package commit is `85c34d1`.

The final Windows installer was assembled from that tested CI application.
A separate upgrade check uses the previously delivered Windows runtime and guest
image to create a disk and install a small Debian package. It then boots the same
disk with the new CI runtime/image, checks dpkg registration and package contents,
a user file, the desktop server, shared-folder writes and clean shutdown. This
upgrade check passed under Wine with the actual old and new Windows binaries;
it does not use or modify the user's persistent folder.

```sh
NATIVE_OLD_RESOURCES=/path/to/previous/resources/native \
NATIVE_NEW_RESOURCES=/path/to/new/resources/native \
  node native/tests/package-upgrade.ts
```

`NATIVE_OLD_EXE` and `NATIVE_NEW_EXE` optionally select launcher wrappers (for
example, Wine). Without them, the test uses the native executable in each resource
directory. It creates and removes its own disposable disk.
