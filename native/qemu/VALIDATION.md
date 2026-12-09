# QEMU desktop validation — 2026-12-09

The application requires WHPX on Windows x64 or HVF on Apple Silicon. An explicit
`KW_QEMU_TEST_TCG=1` environment override is reserved for development tests.
A successful TCG test does not establish hardware-accelerated performance.

| Target | Execution | Result |
| --- | --- | --- |
| Windows x64 | Real WHPX on the hosted Windows runner | Guest, desktop, clipboard, isolated TAP and final installer tests passed. |
| macOS ARM64 | Explicit TCG on the hosted Apple Silicon runner | Guest, desktop, clipboard and bundled dependencies passed under the test launcher; normal installed launch failed on a physical Mac (see below). |
| Linux development host | Explicit TCG, amd64 and arm64 guests | Two-boot guest integration passed for both architectures. |

The Mac runner returned `HV_UNSUPPORTED` for its hardware probe. The app still
selects HVF on a physical Apple Silicon Mac; hardware execution and performance
on that physical Mac remain to be confirmed. macOS integration tests ran with
Homebrew temporarily hidden, so the tested application did not depend on the
builder's QEMU installation, libraries or firmware.

Guest integration covers systemd as PID 1, configurable zram, TUN device creation,
HTTPS access, read-only and read-write shared folders, Unicode file contents,
persistent files across boots, root growth from a 12 GiB to a 16 GiB virtual disk,
and both application shutdown and `sudo shutdown -h now` inside the guest.

The desktop tests boot the actual packaged Electron app, wait for XFCE to draw,
resize the guest display, enter and leave native full screen, share a local
folder, export diagnostics, shut down, reopen the installation and check its
grown disk. Interaction tests use a real GTK window managed by xfwm4, the full
xfdesktop background, clipboard shortcuts in both directions and clipboard
opt-out. They compare exposed wallpaper pixels after dragging a real window.
The validated Windows run cleared the inspected region in 67 ms; the Mac TCG
run took 70 ms. These are bounded interaction checks, not general FPS benchmarks.

The Windows LAN test installs a real TAP-Windows6 driver on a disposable runner,
uses an isolated adapter and a test DHCP server, checks lease acquisition and
renewal, and verifies a 1 MiB download/upload by SHA-256. It does not bridge the
runner's physical network or test a particular home router.

Shared SDK regression checks also passed: TypeScript checks, the 9P suite, and
108 API tests with 9 tests skipped. Android is not packaged in this
edition. Linux GPU passthrough and accelerated guest 3D are not provided.

The final Windows installer was installed and uninstalled on Windows. Its x64
registry entry was verified, and untracked disk/personal files survived
uninstallation. The installer uses an NSIS x86 bootstrap with an explicit
64-bit Windows check; the application and QEMU payload remain x64.

## Build provenance

- Original macOS build (superseded due to the launch regression): application commit `4926abf`, [Mac test job](https://github.com/cnmoro/unkernel/actions/runs/48328372697/job/148390050553).
- Windows: application/installer commit `b8fb1db`, [Windows validation job](https://github.com/cnmoro/unkernel/actions/runs/48331782324/job/148402245484).

Development binaries are unsigned on Windows and ad-hoc signed on macOS;
public macOS releases still require Developer ID signing and notarization.

## macOS launch regression

The original DMG failed before JavaScript startup on a physical M4 with macOS
26.6.2: dyld rejected Electron Framework because the ad-hoc application and its
libraries had no matching Team ID. Static `codesign --verify` and the debugger-
assisted Electron tests had not caught this normal-launch failure.

The development packagers now explicitly grant `allow-jit` and
`disable-library-validation` to Electron and its helpers while retaining hardened
runtime. This is scoped to these ad-hoc development applications, not a change to
macOS security settings. QEMU retains its separately signed hypervisor entitlement.
See [Apple's library validation entitlement documentation](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-library-validation).

The Mac CI runner now uses macOS 26. A new post-DMG test installs into
`/Applications`, verifies the signed executable/helper entitlements and QEMU's
hypervisor entitlement, launches via LaunchServices with no debugger, and requires
an on-screen window and a surviving process. This supplements the guest and
interaction tests. Developer ID signing and notarization remain release work.

The installed-DMG LaunchServices check passed on macOS 26.7.2 for application
commit `54dff84` in run `48377065127`. Both initial macOS 26 runs also passed guest
integration, two-boot desktop/fullscreen checks, and bidirectional clipboard.
Their drag comparison exposed a test synchronization bug: the reference image
still showed the blue initial framebuffer, whereas the final exposed area was
clean black wallpaper. Saved before/after screenshots confirmed this. The test
now waits for the pinned image's black wallpaper to reach the VNC client before
capturing the reference; the exact post-drag comparison and 1500 ms repaint limit
remain unchanged.
