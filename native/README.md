# Native desktop development

Experimental branch: `feat/native-desktop`. The existing browser release remains
separate. The native backend runs the Unkernel Linux kernel and ARM64 Debian
userland in a 64-bit process. The kernel and guest CPU do not run inside Chromium.
Electron provides the window, terminal, noVNC display and folder picker.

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
Android is not yet available in the native window.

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
not reclaim host allocation in this test; real Windows and macOS checks remain
in the platform CI matrix.

Native Debian's zram setup accepts capacities through 256 GiB. The CLI defaults
to half the guest's usable RAM; `NativeMachine` accepts `zramMiB`, and the window
lets the user choose a capacity up to the selected guest RAM or zero to disable
it. This is logical swap capacity, not extra physical memory: compressed pages
consume guest RAM on demand. The matching base initramfs supplies the native
service override even when the Debian image predates this support. Browser
boots retain their existing zram setup.

## Android kernel validation

`KW_NATIVE_GUEST=android` selects separate generated sources and an executable
named `unkernel-native-android`. Build the pinned Android kernel and base
initramfs with `android/build.sh` first, then:

```sh
KW_NATIVE_GUEST=android KW_ANDROID_BUILD="$PWD/vendor/android-build" native/build.sh
vendor/build/native/host-android/unkernel-native-android \
  --initrd vendor/android-build/initramfs/base-test.cpio --memory 1024 \
  --append 'console=hvc0 rdinit=/usr/bin/kwtest' --timeout 180
```

The experimental virtio-gpu 2D backend advertises no host 3D acceleration.
It transports RGBA frames over the authenticated local connection and accepts
keyboard/tablet events. Queue bounds and pixel transfers pass sanitizer tests;
framing, input order and queue limits pass loopback tests. A real Android image
reaches SurfaceFlinger and produces a blank frame; full launcher boot is still
under investigation. Camera and microphone are explicitly unavailable. PCM playback now passes a
guest-to-host sample check (48,000 stereo frames); audible playback in the window
is not implemented yet.
The Linux UP interpreter and JIT, plus the two-CPU JIT, passed Android's kernel suite; the JIT also
wrote and verified 5 GiB in an 8 GiB guest, including pages above 4 GiB. This is
not an Android launcher/GUI boot and must not be described as a completed native
Android port. The Debian window checks the runtime's reported guest ABI and
refuses an Android executable. Keep all images and saved disks separate.

For the Android SMP kernel, include `kw.smp=boot` when running `kwtest`: this
kernel otherwise defers bringing up secondary CPUs until an idle period, allowing
a short test to finish on one CPU. The native Android SDK sets this parameter.
Its two-CPU test passed concurrent atomics, migration and cross-CPU JIT code
invalidation. `native/tests/audio.ts` checks the PCM transport using the Android
base without a distro; `native/tests/android.ts` is the full launcher/reboot test,
which is still pending a passing run. Both accept `NATIVE_EXE` and `NATIVE_INITRD`;
the latter also accepts `NATIVE_DISTRO`, `NATIVE_TEMPLATE` and `NATIVE_CPUS`.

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
packet bridge. Its resolution follows the window size. The terminal stays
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
Daemon startup and creation of the interface have been checked; authenticated
peer traffic has not yet been validated in the native port.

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
Real-Mac execution, Developer ID signing and notarization still need validation.
Do not advertise the compile-only artifact as a finished Mac app.

## Checks and current limits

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

The crash test uses its own temporary disk, confirms an initial write, kills the
host during subsequent writes and checks recovery of a previously synced marker.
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
| 4. Debian/systemd, then SMP | Linux 2/4-CPU kernel tests pass; 2-CPU systemd/network/desktop tests pass; Windows/Wine 2-CPU kernel tests pass; real Windows/Mac SMP pending |
| 5. Persistent disk, import, growth | Wasm-to-native package/files/permissions import passes with original folder unchanged; Linux crash recovery, growth and automatic space reclamation pass |
| 6. Local networking and mapped folders | HTTPS/folder tests and Tailscale installation/TUN pass; two authenticated native guests exchange HTTP through a controlled tailnet via DERP |
| 7. Native JIT | UP and SMP implemented; Linux 2/4-CPU and Windows/Wine 2-CPU kernel tests pass; 5 GiB allocation verified with shared JIT memory; tuning in progress |
| 8. Desktop window | Terminal/graphical session, resize, sharing, reboot and 8→12 GiB growth pass on Linux |
| 9. Windows/macOS delivery | Windows cross-build/Wine tested; real Windows/Mac validation pending |
| 10. Native Android | Separate kernel ABI and UP CPU/JIT tests pass, including 5 GiB allocation; experimental 2D GPU and input transport implemented, stereo PCM transport passes; full Android session/UI integration pending |

Measurements above are development checks from December 2026. Wine tests cover
the Windows native executable; they do not establish that the Windows Electron
shell and Windows folder backend work on a user's PC. No GPU acceleration or
near-native guest CPU performance is claimed. XFCE startup is currently slow.
