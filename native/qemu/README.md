# Hardware-accelerated Debian desktop

This backend runs conventional Debian 13 with QEMU: x86-64 with Windows Hypervisor
Platform (WHPX) on Windows, and ARM64 with Hypervisor Framework (HVF) on Apple
Silicon. Linux development hosts use KVM. The application never silently switches
to CPU emulation when hardware acceleration is unavailable. Android is excluded.

The Electron window retains terminal/desktop switching, text clipboard sharing,
folder selection and clean shutdown. Full screen hides the application's header,
toolbar and diagnostic panel. Press **Ctrl+Alt+F**, or move the pointer to the top
centre and click **Exit full screen**, to leave it. The **Start desktop in full
screen** option is saved on the host. The macOS window uses the native full-screen
Space. noVNC requests the guest resolution for the available window area.
Hardware CPU execution does not imply GPU passthrough or accelerated Linux 3D.

## Windows setup

Enable CPU virtualization in firmware and **Windows Hypervisor Platform** in
Windows Features, then restart Windows if requested. QEMU is bundled with the app;
users do not install QEMU separately. Networking uses the host connection directly;
no Wisp server is needed. An unavailable hypervisor produces a boot
error with setup instructions instead of starting a slower emulator. Windows x64
uses an amd64 Debian image. The optional TAP Ethernet bridge still needs the
separate driver/bridge setup documented in [the native guide](https://github.com/cnmoro/unkernel/blob/feat/native-desktop/native/README.md).

## macOS setup

Use the Apple Silicon build on an Apple Silicon Mac. QEMU and its dependencies
are bundled and signed with the Hypervisor Framework entitlement. Development
packages have ad-hoc signatures; a public release requires Developer ID signing
and notarization. Open the DMG and drag the app to Applications. For a trusted
development download blocked by Gatekeeper, use macOS System Settings → Privacy
& Security → Open Anyway after attempting to open it. The Windows x64 image cannot be opened as an ARM64 installation.

## Own LAN IP on macOS

Select **Own LAN IP (Mac bridge)**, choose the connected Wi-Fi or Ethernet
interface, and click **Enable Mac bridge**. Approve the native macOS administrator
dialog, then start Debian. Starting Debian with a selected, unconfigured bridge
also offers setup. A bundled `socket_vmnet` service connects a second virtual
NIC to the chosen physical interface; Debian requests DHCP from the router with
a stable MAC per saved installation. The internal NAT/control NIC remains for
terminal, VNC and folder sharing. Inspect the LAN address with `ip -4 addr`.

Only the network service runs as root. Electron, QEMU and the guest disk remain
owned by the desktop user. The helper is installed under
`/Library/PrivilegedHelperTools`, with a per-user/interface launch daemon and
private socket directory under `/Library/Application Support/Unkernel/network`.
Setup does not create passwordless sudo rules or change the Mac's physical
interface configuration. The service starts again after a Mac restart. Changing
the helper version can require administrator approval again.

Shut down Debian before changing interfaces or clicking **Remove Mac bridge**.
Removal stops that interface's service and deletes its launch daemon and socket;
the shared helper executable remains available for other configured interfaces.
NAT remains available without this service. The network must allow another device
and DHCP lease; Wi-Fi isolation and managed-network policies may prevent it.
Other LAN devices can reach services listening on Debian's LAN interface.

## Storage and sharing

Choose a local folder to keep a self-contained `unkernel-qemu-amd64.qcow2` or
`unkernel-qemu-arm64.qcow2` disk, together with its matching JSON identity file.
The application remembers the last selected folder across launches. If it is
missing or inaccessible, startup asks you to select a folder or explicitly use
a temporary session; it does not silently boot a fresh temporary installation.
**Use temporary session** forgets the selection without deleting its files.
Back up or move **both files**, with Linux shut down. The identity contains the
private control credentials for that installation; it is not a public manifest.
The disk has no external backing image, so it does not depend on the application
installation directory. QEMU uses its disk locking and flush mechanisms; ext4
provides journal recovery. A crash can still lose unsynced writes. Never run two
copies against one disk. Capacity only grows, and the guest expands its root
filesystem after boot. Scheduled and clean-shutdown TRIM reclaim free blocks.
An abnormal application exit may leave QEMU running; its disk lock prevents a
second writer. Shut down that guest before reopening it; never force-unlock a
live disk. A forced process termination has the same unsynced-write risk as a
power failure.
Without a selected folder, the app uses a temporary installation and deletes it
after QEMU exits.

XFCE starts in `/home/user`, so terminals opened from the desktop inherit the
home directory. Existing disks receive this service setting on desktop startup.
On macOS with US International input, `Shift+Backquote` is a dead tilde: follow
it with Space for `~`, or a letter such as `a` for `ã`.

### Sound

The desktop VM includes an output-only HDA sound card. Debian applications use
PulseAudio, and QEMU plays the sound directly through CoreAudio on macOS or
DirectSound on Windows. Audio does not travel through VNC or Wisp. Adjust Linux
application/output volume in **PulseAudio Volume Control**, and host volume in
the host operating system. Microphone input is not exposed.

New templates include the sound packages. When opening the desktop on an older
saved installation, the app installs the missing packages once; that upgrade
requires working internet access. Audio setup runs in the background; a failure
does not prevent XFCE from opening. The log reports the failure, and reopening
the desktop retries sound setup. Shut down and restart the VM after updating
the app so QEMU can attach the sound card.

To refresh a bundled template locally without modifying a user's saved disk:

```sh
KW_QEMU_RESOURCES='/Applications/Unkernel Desktop.app/Contents/Resources/qemu' \
  node native/qemu/refresh-image.ts /absolute/path/to/new-image
```

The tool boots a fresh copy of the bundled template, applies desktop migrations,
removes build credentials and cloud-init identity, and creates a compact QCOW2
with matching `image.json`. It refuses to replace an existing output image.

Earlier Unkernel/browser disks have a different kernel, architecture or layout.
This backend does not overwrite or boot them. It asks before creating a separate
installation in a folder containing an earlier native disk. Files need migration;
ARM64 packages cannot simply become x86-64 packages on Windows.

Shared folders use the existing bounded 9P server, tunneled over the VM's private
SSH connection. Mounts appear as `/mnt/folder1`, `/mnt/folder2`, etc. The host
explicitly selects each folder and its read-only/read-write policy. No public SSH
or file-sharing listener is opened on the host network. VNC listens only on guest
loopback and is carried over the authenticated SSH connection. A separate key pair
and pinned guest host key are generated for each installation.

## Build images

Use Docker on the development host. Downloads are pinned by SHA-512 in
`images.json`; output is kept outside the source tree. Each image is provisioned
with systemd, XFCE, TigerVNC, SSH and common development tools, then cleaned of its
build credentials and cloud-init identity before publication.

```sh
docker build -t unkernel-qemu-builder -f native/qemu/Dockerfile native/qemu
docker run --rm -v "$PWD:/work" -w /work unkernel-qemu-builder \
  python3 native/qemu/build-image.py amd64 --output /work/vendor/build/qemu/amd64
docker run --rm -v "$PWD:/work" -w /work unkernel-qemu-builder \
  python3 native/qemu/build-image.py arm64 --output /work/vendor/build/qemu/arm64
```

TCG is explicitly used by the image builder so it can cross-build without changing
host firmware. That is separate from the application's mandatory WHPX/HVF/KVM
selection. The builder refuses to overwrite an existing in-progress disk.

## Package

Build the desktop UI from `native/desktop` with `npm ci` and `npm run build`.
For Windows, extract the checksum-pinned QEMU distribution with:

```sh
python3 native/qemu/windows-runtime.py vendor/toolchain/qemu-windows
KW_QEMU_RUNTIME="$PWD/vendor/toolchain/qemu-windows/runtime" \
KW_QEMU_IMAGE="$PWD/vendor/build/qemu/amd64/debian.qcow2" \
  node native/qemu/package.mjs win32 x64
```

Use the existing `native/desktop/installer.py` to turn the complete Windows app
folder into a per-user installer. On an Apple Silicon Mac, install QEMU with
Homebrew for the build, and run:

```sh
KW_QEMU_RUNTIME="$(brew --prefix qemu)" \
KW_QEMU_IMAGE="$PWD/vendor/build/qemu/arm64/debian.qcow2" \
  node native/qemu/package.mjs darwin arm64
```

The Mac packager copies dependent dylibs, rewrites loader paths and signs the
bundled QEMU executable. Packaging must run on macOS. Keep upstream licenses and
corresponding source information with distributions.

## Validation

See [the recorded platform results and limits](https://github.com/cnmoro/unkernel/blob/feat/native-desktop/native/qemu/VALIDATION.md). Use Node.js 24
or newer for these source-level checks. Prebuilt apps bundle their runtime.

```sh
node --test native/qemu/tests/config.ts
node --test native/qemu/tests/macos-network.ts
node --test test/9p.test.ts
node node_modules/typescript/bin/tsc -p native/desktop/tsconfig.json --noEmit
KW_QEMU_RESOURCES=/absolute/path/to/resources node native/qemu/tests/integration.ts
KW_QEMU_RESOURCES=/absolute/path/to/resources node native/qemu/tests/audio.ts
```

`KW_QEMU_TEST_TCG=1` is an explicit development-test override for hosts without a
hypervisor. Results under that override prove guest functionality, not WHPX/HVF
availability or hardware-accelerated performance. Real Windows and Apple Silicon
acceptance must confirm the reported accelerator and full-screen behavior.

On a Mac with the bridge enabled through the application, set
`KW_MAC_BRIDGE_INTERFACE=en0` (or the chosen physical interface) when running
`native/qemu/tests/macos-bridge-integration.ts`. It checks router DHCP, host/guest
file transfers, sharing, desktop connectivity, and switching back to NAT. The
same variable enables bridge coverage in `native/desktop/test.cjs` and
`native/desktop/interaction.cjs`; use `QEMU_DESKTOP_TEST=1` and the packaged
`NATIVE_DESKTOP_EXE` for those UI tests.

The `QEMU desktop` GitHub workflow builds both image architectures, bundles and
signs the Mac runtime, creates Windows Setup and macOS DMG artifacts, and records
a hardware accelerator probe separately from guest and UI tests. Hosted runners
that lack nested virtualization explicitly use TCG for functional tests only.

### Rebuild with an existing bundled Mac runtime

To update the application without installing Homebrew QEMU again, use the
resources from a trusted existing Unkernel QEMU package. The helper is rebuilt
from the pinned source included in this repository; Apple command-line build
tools are required. Build the desktop UI first as above.

```sh
KW_QEMU_BUNDLED_RUNTIME=1 \
KW_QEMU_RUNTIME='/Applications/Unkernel Desktop.app/Contents/Resources/qemu' \
KW_QEMU_IMAGE='/Applications/Unkernel Desktop.app/Contents/Resources/qemu/debian.qcow2' \
  node native/qemu/package.mjs darwin arm64
```

### macOS development signing

Mac packages are ad-hoc signed. Electron and its helpers explicitly enable JIT
and disable library validation within the app, because ad-hoc identities have no
Apple Team ID. Hardened runtime remains enabled. QEMU is signed separately with
its hypervisor entitlement; do not replace this with a recursive re-sign that
strips that entitlement. Public releases require Developer ID signing and
notarization. CI checks an actual installation from the DMG and a normal
LaunchServices launch in addition to signature verification and debugger-assisted
UI tests.

An existing copied development `.app` can be repaired on a Mac without rebuilding
or downloading the guest image:

```sh
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --ignore-scripts --prefix native/desktop
node native/desktop/resign-macos.mjs '/path/to/copied/Unkernel Desktop.app'
```

Work on a copy extracted from the DMG, then create a new DMG from that copy.
The repair tool uses the same signing policy as both package builders and verifies
the resulting bundle. It leaves the bundled QEMU signatures, hypervisor permission,
guest image and resource checksums intact. Verify a normal installed launch with
`open '/Applications/Unkernel Desktop.app'`; debugger-assisted tests alone are
insufficient. These commands do not provide Developer ID notarization.
