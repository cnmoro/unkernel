# Android in the fork

Android is an optional third boot choice beside Debian Terminal and Desktop.
It uses [Wasmdroid](https://github.com/Aditya1404Sal/wasmdroid)'s Android runtime
and LineageOS image recipe. The pinned source is the `android/runtime` git
submodule. Its kernel ABI differs from Debian's, so each environment ships its
own kernel and JavaScript runtime. Debian remains the default. The generated
Android image is roughly 1 GiB and is fetched in byte ranges. First boot can
take several minutes while Android initializes its apps.

## Build the Android assets separately

First follow the main README's Linux builder prerequisites (Node 24+, pnpm,
Zig 0.16, LLVM 22, build tools). Build Debian separately as documented there.
Android also needs Python with PyYAML, Meson, Ninja, pkg-config, OpenSSL,
GNU tar, util-linux, and a host kernel that can mount ext4 and EROFS.
On Ubuntu/Debian:

```sh
sudo apt-get install -y meson ninja-build pkg-config python3-yaml openssl util-linux
```

Use a Linux filesystem with extended attributes for the build directory.
The image builder needs sudo for loop mounts and SELinux labels. Allow tens of
GB of build space; Android input downloads alone exceed 1 GB. The wrapper uses
zstd level 15 for practical build times; set `KW_EROFS_COMPRESS=zstd,level=22`
for a smaller image at a substantially higher compression cost. All following commands run from this fork's root:

```sh
git submodule update --init android/runtime
pnpm install --frozen-lockfile --prod=false
export KW_ANDROID_BUILD="$PWD/vendor/android-build"
export JOBS=8
bash android/build.sh kernel
bash android/build.sh gl
bash android/build.sh image

test -s "$KW_ANDROID_BUILD/bundle/unkernel.wasm"
test -s "$KW_ANDROID_BUILD/gl-wasm/virgl.mjs"
test -s "$KW_ANDROID_BUILD/gl-wasm/virgl.wasm"
test -s "$KW_ANDROID_BUILD/android/android.erofs"
```

`android/prepare.sh` materializes the pinned source under `vendor/android-src`,
applies the patches in `android/patches`, and copies this fork's portable disk
and folder-sharing adapters. Make durable changes in those tracked inputs,
not in the generated directory. The submodule itself stays unchanged.
The build scripts fetch pinned kernel/toolchain/image dependencies and verify
the image inputs. The GL build downloads its Emscripten SDK automatically. `pnpm test:android`
runs the portable disk regression tests against the generated Android runtime.
Do not reuse Debian's patched kernel source tree as Android's source tree.

Image signing matters for upgrades. Without `KW_ANDROID_KEY`, the builder
creates a local test key at `$KW_ANDROID_BUILD/android-test-key.p12`. Preserve
that private key securely across rebuilds. For a deployment, supply your own
RSA PKCS#12 key with `KW_ANDROID_KEY=/absolute/path/release.p12` and export
`KW_ANDROID_KEY_PASS` in the environment. Never commit the key. Keep the same
signer on subsequent releases. The built `android/image.json` records image
inputs and the signing certificate digest. These are community LineageOS
images, without Google Play certification or bundled Google services.

## Package both environments

Explicitly enable Android so a missing asset fails the build instead of
silently producing a Debian-only deployment:

```sh
KW_LOCAL=1 \
KW_KERNEL="$PWD/vendor/build/bundle/unkernel.wasm" \
KW_DISTROS="$PWD/vendor/build/distro" \
KW_ANDROID=1 KW_ANDROID_BUILD="$PWD/vendor/android-build" \
KW_WISP=/wisp/ NITRO_PRESET=node-server pnpm build:web
```

Alternative asset locations can be supplied with `KW_ANDROID_KERNEL`,
`KW_ANDROID_DISTRO` (the EROFS file), and `KW_ANDROID_GL` (the directory holding
both `virgl` files). `KW_ANDROID=0` explicitly produces a Debian-only build.
The default enables Android when its built kernel exists. UI-only development
still prepares the runtime sources; it does not compile a kernel or image.

Deploy the **entire `web/.output`**, using the main README's Node, Caddy, Wisp,
and systemd instructions. It includes:

- `public/android-assets/<content-id>/unkernel.wasm`, `virgl.mjs`, `virgl.wasm`;
- `public/distros/android-<content-hash>.erofs`;
- Debian's separate kernel, distro image and index, and both browser runtimes.

Serve `/android-assets/` and `/distros/` through the included Node handler
(or an equivalent static server with correct byte ranges and MIME types).
Do not copy only the HTML/JavaScript. Preserve COOP `same-origin` and COEP
`require-corp` and HTTPS. The browser must receive HTTP 206 for valid Range
requests; compression of ranged EROFS responses must be disabled. The existing
Wisp service is shared; there is no Android VM running on the VPS.

Before switching production, boot both Debian views and Android, verify the
Android launcher draws, exercise touch/keyboard input, install an ARM64 APK,
share a disposable folder, and shut down/reopen a disposable saved disk.
Keep the old server output for rollback. Shut down guests before upgrading.

## Storage and sharing

When choosing a host directory, Android saves under
`<chosen folder>/unkernel-android/unkernel-data/`. Debian still uses
`<chosen folder>/unkernel-data/`. Select the same **parent directory** on a new
browser to resume Android's installed apps, settings and files. Grant write
permission again. Local folder selection requires a browser exposing the
File System Access directory picker, such as desktop Chrome.

The portable store uses the same write batches, checksums, recovery and
compaction as Debian. Increase its virtual disk capacity at boot; Android's
init grows ext4. Capacity is virtual, not a reservation of host space.
`Power off` asks Android init to shut down, waits for the runtime's final disk
flush, then compacts when thresholds are met. Wait for `Powered off` before
closing. Forced termination can lose unflushed writes or interrupt an app's
transaction. Saving the disk is not a RAM snapshot; each session cold-boots.
Back up the complete folder while powered off. Do not edit its internal files
or open it in two running guests at once.

`Use browser storage` keeps a separate Android disk in that browser profile.
`Temporary session` discards changes on closing. Browser storage cannot move
to another browser without exporting it; use a host folder for portability.

`Share local folder` mounts at `/mnt/folder1`, `/mnt/folder2`, etc. Shares are
read-only unless `Allow guest changes` is checked; writable shares can change
or delete host files. Re-select shares each session. The shell can access these
mounts; an Android app's sandbox, scoped storage and mount namespace may limit
its access. A host mount is not automatically an Android document provider.
POSIX ownership, links and atomic renames are not supported by the browser
folder adapter.

## GPU compatibility and limits

The hosted Wasmdroid page checks whether a browser can restore its saved GPU
capability profile. A powerful GPU can fail that comparison because browser,
OS and driver combinations expose different WebGL features. This fork skips
foreign RAM/GPU snapshots and initializes the renderer with the current
browser's capabilities. Android's disk persists independently.

A real WebGL2 context, WebAssembly JSPI, SharedArrayBuffer and cross-origin
isolation are still required. Diagnostics show the actual WebGL renderer and
boot log. On Windows Chrome with acceleration enabled, inspect `chrome://gpu`
if WebGL2 itself is unavailable; browser/driver restrictions cannot be fixed
by the guest. GPU model alone does not establish compatibility. Software
rendering, where available, can be extremely slow.

The UI offers 2, 3 or 4 GiB RAM and uses up to four emulated CPUs. First boot
can take several minutes, especially while Android prepares apps. This is
ARM64 emulation, not native PC virtualization. Only architecture-independent
or ARM64 APKs are suitable. Networking uses the configured Wisp relay and its
outbound TCP support; it is not a full physical Android network interface.
