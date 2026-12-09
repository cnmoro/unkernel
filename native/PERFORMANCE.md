# Native desktop display performance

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
