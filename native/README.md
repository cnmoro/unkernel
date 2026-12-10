# Native desktop development

Experimental branch: `feat/native-desktop`. The existing browser release remains
separate. The native backend runs the Unkernel Linux kernel and ARM64 Debian
userland in a 64-bit process. The kernel and guest CPU do not run inside Chromium.
Electron provides the window, terminal, noVNC display and folder picker.

The Debian desktop shares text clipboard contents with the host through the
**Share text clipboard** switch. Ctrl+C/Ctrl+V work in desktop applications;
macOS Command+C/Command+V are translated to guest Control shortcuts. Terminal
applications inside XFCE normally use Ctrl+Shift+C/Ctrl+Shift+V. Images and files
are not clipboard transfers; use **Share a folder** for files. Clipboard text is
limited to 1 MiB, host reads occur while the desktop window is focused, and X11
PRIMARY selection remains separate from the clipboard.

**Simple desktop background**, enabled by default, replaces the XFCE desktop
manager with a solid root background. The panel, windows and Thunar remain;
desktop icons and wallpaper are unavailable in this mode. This addresses a
reported Windows case where trails appeared after xfdesktop started and vanished
when it exited. Clear the option before boot for the full desktop. A temporary
systemd service bind mount applies the choice even to restored sessions, without
changing installed binaries or the user's saved XFCE configuration.

**Lightweight window dragging**, enabled by default, moves/resizes an outline and
redraws the window contents on release. Clear it before starting the desktop to
move live contents instead. Native sessions also disable XFCE compositing, even
when an existing persistent home overrides the image defaults. Windows requests
1 ms timer resolution while the VM runs and releases it at shutdown. This reduces
coarse scheduling waits; it does not provide GPU acceleration. See
[display measurements and their limits](PERFORMANCE.md).

## Own router IP on Windows Ethernet

Networking defaults to libslirp NAT (`10.0.2.15`), using the host connection
without Wisp. The Windows Debian build also supports **Own LAN IP (Ethernet
bridge)**. This requires a dedicated TAP-Windows6 adapter connected to a Windows
bridge with your physical **wired Ethernet** adapter:

1. Get the signed [OpenVPN Community installer](https://openvpn.net/community-downloads/).
   In Customize, enable the **TAP-Windows6** adapter component. Driver installation
   requires administrator rights; no VPN account, tunnel or subscription is needed.
   Wintun and DCO adapters are different devices and cannot be selected here.
   If OpenVPN is already installed and its TAP adapter is in use, create a
   separate adapter with its `tapctl` utility before proceeding.
2. Open Windows Network Connections (`Win+R`, `ncpa.cpl`). Select the dedicated
   TAP adapter and your wired Ethernet adapter; right-click **Bridge Connections**.
   This administrator operation can briefly reconnect Windows. Do not bridge an
   adapter already used by a VPN. The app has buttons for the download page and
   Network Connections but never changes the physical NIC automatically.
3. In Unkernel select **Own LAN IP (Ethernet bridge)**, refresh the adapter list,
   and select the TAP adapter. Start Debian. The router supplies DHCP; inspect the
   result with `ip -4 addr show eth0` and `ip route`. A transient guest service,
   `unkernel-lan-dhcp`, retries and renews the lease while this session runs.

The guest MAC is stable for a particular TAP adapter and distinct from the host
adapter MAC. A DHCP reservation can therefore give Debian a stable router IP.
The router must permit another MAC/lease. Other LAN devices can reach listening
guest services directly; apply guest firewall rules as you would for a physical
Linux PC. Windows bridge behavior depends on the Ethernet driver and network.
This TAP backend is not offered for macOS or Wi-Fi. The separate [QEMU desktop](qemu/README.md#own-lan-ip-on-macos) supports a macOS bridge through its bundled network service. NAT remains available everywhere.

To undo: shut down Debian, remove the adapters from the Windows Network Bridge,
and select NAT in Unkernel. Removing a bridge or TAP adapter does not change the
persistent guest disk. An unavailable/busy TAP adapter produces a boot error;
the app does not silently fall back to NAT. If Windows reports access denied,
check the dedicated TAP adapter’s Advanced property **Non-Admin Access** and
set it to **Allowed** during administrator setup. The native CLI accepts `--tap {GUID}`;
this option cannot be combined with NAT `--forward` rules.

The TAP integration check uses a real Windows driver and a dedicated isolated
adapter, including DHCP assignment/renewal, ARP and a 1 MiB TCP upload/download.
These passed on Windows Server 2025 on 2026-12-09. It does not bridge the CI
machine's physical NIC or prove DHCP interoperability with every consumer router.

The Memory64 kernel is converted ahead of time to C with pinned WABT 1.0.39 and
compiled to a native executable. WebAssembly is a build intermediate. ARM64 user
instructions use an AOT interpreter and an optional native Cranelift JIT. This is
not hardware virtualization: an x86 Windows PC still emulates ARM64 instructions.
Both single-CPU and experimental SMP runtimes support the interpreter and optional
JIT, with up to 16 CPUs. Native builds declare a 256 GiB RAM ceiling; the UI
reserves host RAM and limits the selection to the smaller of that ceiling and
the machine's physical RAM minus 2 GiB. A 32 GiB guest has been tested with a
17 GiB allocation, including physical pages above 16 GiB, in the UP interpreter
and two-CPU JIT. The Windows UP JIT also passed this allocation test under
Wine. Larger configurations are not yet validated.
The separate Android kernel ABI has experimental 2D graphics and input transport;
Android can be enabled with separate assets. Linux tests cover first boot,
launcher/Settings, clean shutdown, reboot and persistent shared-folder writes.

## Build the runtime

Use a 64-bit Linux development host, C/C++ compilers, CMake, Git, Python 3, Node
24+, Zig 0.16 and the kernel toolchain described in the root README. Install
libslirp development files for networking (`libslirp-dev` on Debian/Ubuntu).
Without them CMake explicitly builds a runtime **without networking**.

First build the **unlowered UP Memory64** kernel and matching guest images using
the root build instructions. Typical targets are:

```sh
kernel/build.sh toolchain
kernel/build.sh kernel
kernel/build.sh datadisk
kernel/build.sh base
kernel/build.sh distro debian
KW_NATIVE_KERNEL="$PWD/vendor/build/kernel/vmlinux" native/build.sh
```

Do not pass `unkernel.wasm` (the web bundle) or a lowered Memory32 kernel.
For the SMP kernel, set `KW_NATIVE_SMP=1` and point `KW_NATIVE_KERNEL` at its
unlowered `kernel-smp/vmlinux`; this produces `host-smp/unkernel-native` and
`generated-smp/`. The script applies the tracked WABT patch for atomic waits,
notifications and shared-memory bulk operations. Use `--cpus 2` to select CPUs.
`KW_NATIVE_BUILD`, `KW_NATIVE_WABT` and `JOBS` override build
locations and parallelism. `KW_NATIVE_GENERATE_ONLY=1` stops after C generation.
Generated files and binaries stay under `vendor/` and are not tracked. Before
conversion, `memory-limit.c` rewrites only the maximum of the native copy's
Memory64 import. The original kernel and its browser memory limits stay intact.

Boot a CLI session, attaching disks in this order:

```sh
vendor/build/native/host/unkernel-native \
  --initrd vendor/build/initramfs/base.cpio --memory 8192 \
  --disk-ro vendor/build/distro/debian.erofs --disk /path/to/data.img \
  --append 'console=hvc0 kw.growdata=1'
```

Omit `--disk` for a temporary session. `sudo shutdown -h now` powers off the guest,
then the host flushes and closes its disks. Exit codes are 0 (poweroff), 2
(restart), 124 (test timeout), 253 (panic), 254 (trap) and 255 (host failure).
`--timeout SECONDS` forcibly stops a test; it is not a clean shutdown.

Writable native disks support guest discard: Linux hole punching, Windows
sparse-file zero ranges and macOS `F_PUNCHHOLE`. Ext4 enables discard when the
host advertises it. On native Debian, `kw-native-trim.service` also runs TRIM at
boot and clean shutdown; manual `sudo fstrim /data` is available. Reclamation
preserves the disk's logical capacity and releases only blocks the guest marks
unused. Unsupported host filesystems can reject TRIM without preventing shutdown.
Linux tests verify reclaimed host space, surviving files and reboot, including
shutdown with continuous discard disabled. Wine's zero-range implementation did
not reclaim host allocation in this test. Real Windows x64 and macOS ARM64
CI tests pass, including physical host-space reclamation and reboot.

Native Debian's zram setup accepts capacities through 256 GiB. The CLI defaults
to half the guest's usable RAM; `NativeMachine` accepts `zramMiB`, and the window
lets the user choose a capacity up to the selected guest RAM or zero to disable
it. This is logical swap capacity, not extra physical memory: compressed pages
consume guest RAM on demand. The matching base initramfs supplies the native
service override even when the Debian image predates this support. Browser
boots retain their existing zram setup.

## Native Android (experimental)

Android uses a separate kernel ABI, image, initramfs and saved disk. Build its
pinned browser assets as described in `android/README.md`, then build the native
software-display kernel separately:

```sh
android/build.sh kernel
android/build.sh image
native/android-kernel.sh
native/android-base.sh
KW_NATIVE_GUEST=android native/build.sh
KW_NATIVE_GUEST=android KW_NATIVE_SMP=1 native/build.sh
```

`native/android-kernel.sh` creates an isolated Linux worktree and allows the
Android minigbm allocator's per-resource dumb-buffer ioctls on DRM render nodes.
It also enables RGBA framebuffers backed by guest-memory virtio blobs. The host
implements the standard blob scanout commands, including pixel format, stride
and offsets, without advertising 3D or host-visible GPU memory.
Without this compatibility change, SurfaceFlinger starts but buffer allocation
fails with EACCES and the screen stays blank. The regression test fails on the
original kernel and passes on the corrected two-CPU kernel. Browser kernel
outputs are not modified. `KW_NATIVE_ANDROID_BUILD` overrides the new kernel
output directory (default `vendor/build/native/android-kernel`);
`KW_ANDROID_SOURCE` selects the prepared Android source directory.

The native runtime outputs are `vendor/build/native/host-android/unkernel-native-android`
and `host-android-smp/unkernel-native-android`. To enable the optional Cranelift JIT,
configure their CMake build with the matching `WASMTIME_ROOT` as described below.
The window enables Android only when matching runtime assets are present:

- `unkernel-native-android` (append `.exe` on Windows), optionally `unkernel-native-android-smp`;
- `android-base.cpio`, copied from `vendor/build/native/android-base/base.cpio`;
- `android.erofs`, copied from Android's `android/android.erofs`.

Use the same native resource directory as Debian. The system selector keeps
Debian's saved `unkernel-native-data.img` separate from Android's
`unkernel-native-android.img`, including when importing a browser folder. A
nonpersistent Android session uses a temporary local disk removed when its
process exits; Android requires a disk even for a temporary session. Mapped
folders appear at `/mnt/folderN`. The window supplies a terminal, portrait canvas,
keyboard/touch controls and bounded PCM playback. The compressed-swap control is
currently Debian-only. Camera/microphone, USB and Bluetooth passthrough are absent. Folder mounts are
available to the root terminal; this does not register an Android Storage Access
Framework provider for ordinary apps.

Graphics use virtio-gpu 2D and Android software rendering, with no host GPU or
VirGL acceleration advertised. The interpreter is the default for both guests;
JIT remains an experimental option. Android startup and first app draws are slow:
SwiftShader compiles shaders inside the emulated ARM64 guest. A sampled launcher
trace showed its main thread waiting on LLVM shader optimization; the interpreter
completed that draw while JIT exceeded the acceptance deadline. This is not a
claim of native GPU performance. The Linux backend passes first-boot and reboot
checks for the launcher and Settings, persistent files and shared-folder writes.
The Linux packaged window also passes launcher/Settings, folder sharing, input,
resize and flushed shutdown checks. Android remains experimental.
The native base sets `pm.dexopt.first-boot=skip` only on native Android boots to
avoid verifying every bundled app before showing the interface. ART still verifies
code when loaded and retains its background compiler. The browser base is preserved.
It also overlays the pinned SwiftShader driver with shader optimization disabled
to shorten first draws under CPU emulation. The driver SHA-256 is checked before
patching; unknown versions stop the build. See [native display changes](android/README.md)
for the equivalent source patch, evidence and image/tool path overrides.
The two-CPU kernel/JIT suite, shared-folder read/write, 2D queue bounds and PCM
transport tests pass. The PCM test checks 48,000 stereo frames plus OSS drain
padding; it does not prove sound from physical speakers. UP tests also wrote and
verified 5 GiB in an 8 GiB guest, including pages above 4 GiB.
Keyboard press/release and touchscreen coordinates/press/release also pass an
end-to-end test reading the guest's evdev devices. The Windows Android SMP/JIT
kernel passes its kernel suite under Wine. A real guest KMS modeset also checks
RGBA quadrant pixels delivered to the host on Linux and Windows/Wine. That test
powers off from CPU 1 and checks that device cleanup does not race CPU 0.
Native shutdown serializes all CPUs before closing networking, bridge and disks.

For Android SMP kernel tests, add `kw.smp=boot`; otherwise that kernel defers
secondary CPUs until an idle period and a short test can finish on one CPU.
The SDK sets this parameter. Device and acceptance checks:

```sh
NATIVE_EXE="$PWD/vendor/build/native/host-android-smp/unkernel-native-android" \
NATIVE_CPUS=2 NATIVE_INITRD="$PWD/vendor/android-build/initramfs/base.cpio" \
native/tests/android-drm.sh

NATIVE_EXE="$PWD/vendor/build/native/host-android/unkernel-native-android" \
NATIVE_INITRD="$PWD/vendor/android-build/initramfs/base.cpio" node native/tests/audio.ts

NATIVE_EXE="$PWD/vendor/build/native/host-android-smp/unkernel-native-android" \
NATIVE_CPUS=2 NATIVE_INITRD="$PWD/vendor/android-build/initramfs/base.cpio" \
node native/tests/input.ts

NATIVE_EXE="$PWD/vendor/build/native/host-android-smp/unkernel-native-android" \
NATIVE_INITRD="$PWD/vendor/build/native/android-base/base.cpio" \
node native/tests/gpu-scanout.ts

NATIVE_EXE="$PWD/vendor/build/native/host-android-smp/unkernel-native-android" \
NATIVE_CPUS=2 node native/tests/android.ts
```

The last test also accepts `NATIVE_DISTRO`, `NATIVE_INITRD` and `NATIVE_TEMPLATE`.
With the complete resource directory configured, run the Android window check
with `KW_NATIVE_RESOURCES=/absolute/resources node native/desktop/android-test.cjs`
(on headless Linux, use `xvfb-run -a`). Tests use disposable disks.

For packaging, additionally set `KW_NATIVE_ANDROID_RUNTIME`, optionally
`KW_NATIVE_ANDROID_SMP_RUNTIME`, and `KW_NATIVE_ANDROID_ASSETS` (a directory with
Android's `base.cpio` and `android.erofs`) when running `native/desktop/package.mjs`.
Use executables built for the package's OS and architecture.
Prepare that directory with the native base, rather than the browser base:

```sh
mkdir -p vendor/build/native/android-assets
cp vendor/build/native/android-base/base.cpio vendor/build/native/android-assets/base.cpio
cp vendor/android-build/android/android.erofs vendor/build/native/android-assets/android.erofs
export KW_NATIVE_ANDROID_ASSETS="$PWD/vendor/build/native/android-assets"
```

Use `CC=clang KW_NATIVE_CFLAGS='-O2 -DNDEBUG' native/build.sh` for a fresh native
build with Clang and lower optimization cost. CI uses this for its Linux test
runtime; flags apply only to native compilation, not to browser assets.

## Optional native CPU JIT

Fetch the checksum-pinned Wasmtime C API with `python3 native/wasmtime-deps.py
x86_64-linux` (or `x86_64-windows` / `aarch64-macos`). Pass the printed directory as
`-DWASMTIME_ROOT=...` when configuring CMake. With `--jit`, the runtime compiles hot ARM64
blocks to native machine code using Cranelift. Its IR remains WebAssembly; the
Linux kernel itself stays AOT C. Both tiers access the same guest memory.
The interpreter is the default; `--no-jit` also selects it explicitly. A build without this dependency
uses the interpreter. CMake copies the JIT shared library beside the executable.
The Windows import library is `lib/wasmtime.dll.lib`, not the static `.lib`.

Linux and Windows/Wine kernel tests passed with native JIT; the 5 GiB allocation
test also passed with JIT. Kernel-suite timing is not a desktop benchmark. The desktop exposes JIT as an
experimental opt-in. SMP uses one Wasmtime-owned shared memory allocation for
the AOT kernel and every CPU's JIT stores, with per-CPU function tables.
Cranelift compilation and host-call overhead still need workload tuning; do not
assume all applications are faster. `KW_NATIVE_JIT_TRACE=1` logs compilation and
call samples for diagnosis. Wasmtime is pinned to 48.0.11 with its Apache-2.0
license and LLVM exception.

An exploratory run on Linux, Ryzen 7 3700X, with 4 GiB guest RAM and the same
Debian image produced these wall-clock timings (`native/tests/benchmark.ts`):

| Workload | 1 CPU interpreter | 1 CPU JIT | 2 CPUs interpreter |
| --- | ---: | ---: | ---: |
| Boot through systemd running | 11.32 s | 32.92 s | 8.42 s |
| Compile a small C program with `cc -O2` | 1.63 s | 6.07 s | 1.74 s |
| Run its 2 million integer iterations | 88 ms | 47 ms | 134 ms |
| Start service and obtain VNC connection | 1.08 s | 3.14 s | 0.73 s |

These are single exploratory samples, not statistical benchmarks or full desktop
render timings. The two single-CPU runs used the same Clang `-O3` executable;
the SMP executable used `-O2`. This supports keeping the interpreter as the
default while JIT startup/compilation overhead is improved. Run with
`NATIVE_JIT=0` for the UP interpreter; select the SMP executable through
`NATIVE_EXE` and `NATIVE_CPUS=2` for multicore.

## Window with terminal and XFCE

Assemble a directory containing `unkernel-native` (or `unkernel-native.exe`),
`base.cpio`, `debian.erofs` and `kwdata.kwsparse.gz`, from the matching builds above.
The Debian image must include the fork's XFCE, TigerVNC and kw-desktop service.
A plain upstream image cannot provide this desktop.

```sh
cd native/desktop
npm ci
npm run setup
npm run build
KW_NATIVE_RESOURCES=/absolute/path/to/assets npm start
```

Optionally include the SMP executable as `unkernel-native-smp` (with `.exe` on
Windows) in that directory to enable the CPU selector. Packaging accepts its
source path through `KW_NATIVE_SMP_RUNTIME`. Build both executables with
`WASMTIME_ROOT` to offer JIT with either CPU configuration. The window queries
`--features` from each executable to discover its actual limits and JIT support.

Choose RAM, compressed swap capacity, CPUs and disk capacity, optionally select a storage folder, and start
Debian. The application creates `unkernel-native-data.img` there. Reopening the
same folder reuses installed packages and files. The disk capacity is its logical
maximum, not an assertion that the host has that much free space. Growing it
requires a stopped guest; the next boot expands ext4 through `kw.growdata=1`.
The desktop button starts XFCE and connects to guest-local TigerVNC through the
packet bridge. The native client negotiates lossless Tight at compression level 0
and CopyRect, avoiding JPEG encoding in the emulated guest. Both ends of the
loopback bridge disable Nagle buffering to avoid delayed-ACK stalls on
small input and display messages. Its resolution follows the window size. The terminal stays
available as a separate view. Closing the window requests a guest shutdown; on
failure the window stays open for inspection rather than silently killing Linux.

“Share a folder” mounts the selected directory at `/mnt/folder1`, then folder2,
and so on. Read-only is the default. Mounts last for the running session.
“Export diagnostics” saves the boot log, host version and storage information locally;
it includes local paths and does not upload anything.
Networking uses libslirp and the host's network directly, without a Wisp server.
The guest does not get unrestricted access to host loopback services. Explicit
TCP forwards use `--forward 8080:80`, bound only to host 127.0.0.1.

The native runtime adds `kw.native=1` to the guest command line. A matching base
image uses this to let Tailscale create its normal `tailscale0` TUN interface;
the same image retains the existing userspace/SOCKS5 mode in browser guests.
Install with the official script and authenticate with `sudo tailscale up`.
Two authenticated native guests exchanged HTTP over their TUN interfaces in
the controlled tailnet test. That test used DERP; direct peer-to-peer UDP remains
unverified.

## Import an existing browser disk

Shut down the browser guest first. Select an empty destination storage folder,
then “Import browser disk…” and select the source's `unkernel-data` directory
(the one containing `disk.json`). Import validates checkpoint/transaction
records, preserves the source and refuses to replace an existing native disk.
Changes detected in the source during import abort publication. Browser locks
and native OS locks do not interoperate: keep the browser guest stopped.

For scripted use, the Python importer also accepts a sparse template:

```sh
python3 native/disk.py folder /path/to/unkernel-data /path/to/new-data.img
python3 native/disk.py kwsparse vendor/build/disk/kwdata.kwsparse.gz /path/to/new-data.img
vendor/build/native/host/unkernel-native --grow-disk /path/to/new-data.img --size-gib 32
```

Never shrink an existing disk. The runtime takes an exclusive lock on writable
images and rejects a second writer. Windows disk creation/import/growth requests sparse files explicitly; use a
filesystem supporting them, such as NTFS. A 64 GiB logical image therefore does
not reserve 64 GiB immediately.
The native file backend propagates flushes
to the host and reports final flush failures as failures. A crash or host power
loss can still lose recent writes or require ext4 recovery. Copy a stopped disk
for a backup; these mechanisms are not a guarantee against corruption.

## Windows build and portable package

The cross-build requires Zig 0.16, LLVM ar/ranlib and the generated C directory.
`windows-deps.sh` downloads checksum-pinned MSYS2 libslirp/GLib dependencies into
`vendor/`, without installing them on the development host.

```sh
native/windows-deps.sh
cmake -S native -B vendor/build/native/windows \
  -DCMAKE_TOOLCHAIN_FILE="$PWD/native/cmake/windows-zig.cmake" \
  -DWABT_ROOT="$PWD/vendor/src/wabt-native" \
  -DKERNEL_C_DIR="$PWD/vendor/build/native/generated" \
  -DSLIRP_INCLUDE_DIR="$PWD/vendor/toolchain/native-windows/mingw64/include" \
  -DSLIRP_LIBRARY="$PWD/vendor/toolchain/native-windows/mingw64/lib/libslirp.dll.a" \
  -DCMAKE_BUILD_TYPE=Release
cmake --build vendor/build/native/windows --parallel 4
KW_NATIVE_RUNTIME="$PWD/vendor/build/native/windows/unkernel-native.exe" \
KW_NATIVE_ASSETS=/absolute/path/to/assets node native/desktop/package.mjs win32 x64
```

The output directory under `vendor/build/native/packages/` contains
`unkernel-desktop.exe` and its dependencies. Keep the whole directory together;
the executable is not a single-file distribution. This is an unsigned development
build. Packaging does not imply a Windows hardware validation or a public release.
Linux packaging uses the same script with `linux x64` and the Linux executable.
For JIT packages, keep the pinned Wasmtime extraction available for its license,
or set `KW_NATIVE_WASMTIME_LICENSE` to that license file. Packages include a
`build.json` recording the source commit, dirty-tree status and enabled backends.
New native builds also provide `runtime-build.txt` (and the SMP equivalent) with
compiler/optimization settings. Packaging rejects recorded low-optimization builds;
use Release with `-O3` for distributed runtimes. An existing local CMake cache can
retain an older `-O1` override, so check these records when packaging.

With NSIS installed, generate a per-user installer from the complete package:

```sh
python3 native/desktop/installer.py \
  'vendor/build/native/packages/Unkernel Desktop-win32-x64' \
  vendor/build/native/packages/Unkernel-Desktop-Setup.exe
```

`MAKENSIS` overrides the compiler path. The installer requires no administrator
rights and creates Start menu shortcuts. Its uninstaller enumerates packaged
files instead of recursively deleting the installation directory, preserving
untracked user disks. Close the application before updating or uninstalling.
The installer is an unsigned development artifact; public distribution still
requires the corresponding source bundle and production signing workflow.

## macOS ARM64

A compile-only cross-build is available with `native/cmake/macos-zig.cmake`.
It does not supply macOS libslirp dependencies and is not a usable networking
release by itself. On a real Apple Silicon Mac, install CMake and libslirp, build
against the generated C and pinned WABT source with the native Apple compiler,
and package using `node native/desktop/package.mjs darwin arm64`. The package
receives an ad-hoc signature for local development, preserving the separately
signed native runtimes. This is not a Developer ID signature or notarization.
Packaging must run on macOS: `macos-libraries.py` copies non-system dylibs,
rewrites their loader paths and applies ad-hoc signatures with JIT entitlements.
The native Apple Silicon build passes kernel, services, crash recovery, discard,
zram and packaged two-boot GUI tests on the macOS CI runner. Successful workflow
runs retain the tested application archive for 14 days. Developer ID signing and
notarization still require release credentials; the ad-hoc build is for development.

## Checks and current limits

`native/tests/resume.ts` pauses a disposable native VM process for three seconds
and checks its pending guest timer, persistent file and a new HTTPS connection
after resuming. It passes on Linux and runs in the platform CI matrix. This is
a process-pause simulation, not a physical laptop sleep/wake test.

```sh
node --test native/tests/import-folder.ts
python3 -m unittest discover -s native/tests -p test_disk.py
node node_modules/typescript/bin/tsc -p native/tsconfig.json --noEmit
node node_modules/typescript/bin/tsc -p native/desktop/tsconfig.json --noEmit
NATIVE_EXE=/absolute/path/to/unkernel-native \
NATIVE_INITRD=/absolute/path/to/base.cpio NATIVE_DISTRO=/absolute/path/to/debian.erofs \
  node native/tests/integration.ts
KW_NATIVE_RESOURCES=/absolute/path/to/assets node native/desktop/test.cjs
node native/tests/crash-recovery.ts
# Optional external download, isolated to a disposable guest:
NATIVE_NETWORK_INSTALL=1 node native/tests/tailscale.ts
```

Measured display results and the comparison methodology are in
[PERFORMANCE.md](https://github.com/cnmoro/unkernel/blob/feat/native-desktop/native/PERFORMANCE.md).

The native display regression moves an X11 child window 60 times over a textured
background, checks the exposed pixels against the source image, reconnects VNC,
and repeats. It exercises the packaged encoding negotiation as well as repainting:

```sh
node --test native/tests/vnc-encodings.ts native/tests/package-config.ts
PAINT_TEXTURE=1 KW_NATIVE_RESOURCES=/absolute/path/to/assets \
  node native/desktop/performance.cjs
```

Use `xvfb-run -a` before `node` on headless Linux. Set `NATIVE_DESKTOP_EXE` instead
of `KW_NATIVE_RESOURCES` to test a packaged app. For an interleaved comparison,
set `PAINT_MODES=tight,local,tight,local,tight,local`; `tight` restores the previous
JPEG/compression preferences only inside the test. Discard the first cold sample,
keep CPU/JIT settings identical, and avoid other CPU-intensive work. Use
`PAINT_SETTLE_MS=120000` for performance comparisons so XFCE autostart finishes
before measurement (the default 15-second delay keeps regression tests shorter). The reported
durations include the workload's intentional 30 Hz pacing; they are not a game
FPS benchmark. Pixel differences in `tight` can include expected JPEG loss;
`local` and `default` require exact pixels. `default` tests the shipped settings
without overriding the negotiated encodings.

The crash test uses its own temporary disk, confirms an initial write, kills the
host during subsequent writes with a shared folder mounted, and checks recovery
of a previously synced marker. On Linux, `native/tests/resource-limits.py` uses
per-process limits to force guest-memory allocation and disk-growth failures,
checks existing bytes remain intact, and confirms disk locks are released. This
is controlled failure injection, not a test of exhausting the host filesystem or
physical RAM; those conditions and physical sleep/wake remain release checks.
It does not simulate a host power failure or guarantee preservation of unsynced
writes. The Tailscale test checks installation, `/dev/net/tun` and daemon startup;
authenticated peer traffic has also passed the separate `tailnet.ts` test:
two disposable native Debian guests enroll with a local Headscale server and
exchange HTTP through `tailscale0`. The observed path used Tailscale's São Paulo
DERP relay; direct UDP connectivity and a personal Tailscale account login are
not established by that result.

The optional authenticated test needs a local Headscale binary. The Linux
amd64 binary `headscale_0.29.5_linux_amd64` from the official
[Headscale v0.29.5 release](https://github.com/juanfont/headscale/releases/tag/v0.29.5)
has SHA-256 `e979d27fe17d924d33bb6ab7504f6338d0635989a0cfdcfbc0ceb637dbcbe980`.
The test creates and removes its own control database and credentials, installs
Tailscale in two temporary guests and never uses the host's Tailscale daemon.
Control traffic goes through a private vsock proxy so the runtime's default
host-loopback isolation remains enabled. Peer HTTP uses the guest TUN and native
network. Public DERP relays can be used when a direct path is unavailable.

```sh
NATIVE_NETWORK_INSTALL=1 NATIVE_HEADSCALE=/absolute/path/to/headscale \
  node native/tests/tailnet.ts
```

`node native/tests/browser-import.ts` installs a local Debian package in the
Wasm guest using the production browser folder store, compacts it, imports it
and checks the package database, executable, files, permissions and symlink in
the native guest. A Node filesystem adapter exercises the File System Access
contract; this is not a browser picker/UI test. `BROWSER_KERNEL` selects the
matching browser bundle. Hashes verify that importing and subsequent native
writes leave the source folder unchanged.

`node native/tests/zram.ts` checks automatic, custom and disabled zram with a
32 GiB guest by default (`NATIVE_TEST_MEMORY=2048` for smaller CI machines),
then pages out 64 MiB and verifies the data after swapping it back in. The
uniform-page workload tests correctness, not a typical compression ratio.

`node native/tests/discard.ts` checks physical allocation before/after guest
TRIM, automatic shutdown reclamation and reboot with surviving data. It uses
its own temporary disk. On a headless Linux builder, run the desktop test under
`xvfb-run -a`. Set `NATIVE_DESKTOP_EXE` to the packaged app's executable to
exercise its embedded resources rather than the development checkout. The
platform CI uses that mode; the packaged Linux app passed the full lifecycle.
`native/tests/high-memory.sh` compiles a static PID 1 test, appends it to a
matching initramfs and checks physical pages through pagemap. It defaults to
an 8 GiB guest and a 5 GiB allocation. To exercise the former 16 GiB boundary:

```sh
NATIVE_EXE="$PWD/vendor/build/native/host-smp/unkernel-native" \
NATIVE_CPUS=2 NATIVE_JIT=1 NATIVE_MEMORY_MIB=32768 \
NATIVE_TOUCH_GIB=17 NATIVE_BOUNDARY_GIB=16 native/tests/high-memory.sh
```

Run only on a host with sufficient available memory. Merely displaying the
configured size in `free` is not considered sufficient validation.

| Stage | Current state |
| --- | --- |
| 1. Branch and native architecture | Implemented |
| 2. Kernel boot and stackful task switching | Linux and Windows/Wine kwtest pass |
| 3. More than 4 GiB RAM | Linux 32 GiB boot and 17 GiB allocation verified with UP interpreter and SMP JIT |
| 4. Debian/systemd, then SMP | Linux 2/4-CPU kernel tests pass; 2-CPU systemd/network/desktop tests pass; Windows/Wine 2-CPU kernel tests pass; Windows x64 and macOS ARM64 kernel/service tests pass in CI |
| 5. Persistent disk, import, growth | Wasm-to-native package/files/permissions import passes with original folder unchanged; Linux crash recovery, growth and automatic space reclamation pass |
| 6. Local networking and mapped folders | HTTPS/folder tests and Tailscale installation/TUN pass; two authenticated native guests exchange HTTP through a controlled tailnet via DERP |
| 7. Native JIT | UP and SMP implemented; Linux 2/4-CPU and Windows/Wine 2-CPU kernel tests pass; 5 GiB allocation verified with shared JIT memory; tuning in progress |
| 8. Desktop window | Terminal/graphical session, resize, sharing, reboot and 8→12 GiB growth pass on Linux, Windows x64 and macOS ARM64 |
| 9. Windows/macOS delivery | Linux, Windows x64 and macOS ARM64 packaged GUI pass in CI; installer ownership checks pass on Windows; complete installer checks pass under Wine |
| 10. Native Android | Separate kernel ABI and UP CPU/JIT tests pass, including 5 GiB allocation; software 2D display, evdev input and PCM transport pass; Linux first-boot/reboot launcher, Settings, persistent files, shared folders and 8→12 GiB growth pass; Linux packaged window passes launcher/Settings, shared folder, input, resize and shutdown |

Measurements above are development checks from December 2026. The full Debian
platform matrix passed in [CI run 48225397450](https://github.com/cnmoro/unkernel/actions/runs/48225397450),
including the packaged Electron window on real Windows x64 and macOS ARM64 runners.
These runners do not substitute for physical-device sleep/wake or GPU testing.
Android graphical acceptance has been exercised on Linux. Windows Android kernel
and device tests run under Wine; the full Android UI on real Windows and macOS
has not been validated. CI application archives contain Debian only; Android
requires the separately built assets described above.
No GPU acceleration or near-native guest CPU performance is claimed. XFCE startup
is currently slow.
