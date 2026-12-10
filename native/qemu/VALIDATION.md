# QEMU desktop validation — 2026-12-09

The application requires WHPX on Windows x64 or HVF on Apple Silicon. An explicit
`KW_QEMU_TEST_TCG=1` environment override is reserved for development tests.
A successful TCG test does not establish hardware-accelerated performance.

| Target | Execution | Result |
| --- | --- | --- |
| Windows x64 | Real WHPX on the hosted Windows runner | Guest, desktop, clipboard, isolated TAP and final installer tests passed. |
| macOS ARM64 | Real HVF on Apple M4, macOS 26.6.2 | Repaired installed app launches normally; guest, two-boot desktop/fullscreen, folder, disk-growth, bidirectional clipboard/opt-out and real-window dragging checks passed. |
| Linux development host | Explicit TCG, amd64 and arm64 guests | Two-boot guest integration passed for both architectures. |

The hosted Mac runner returned `HV_UNSUPPORTED`, so its functional tests used
explicit TCG. Subsequent physical-M4 tests confirmed HVF and actual guest execution.
General performance is not established by these bounded checks. The earlier hosted
integration tests ran with Homebrew temporarily hidden, exercising the bundled
QEMU libraries and firmware without the builder's installation.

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

## Repaired physical-Mac build

The delivered repair preserves application/runtime payload commit `4926abf` and
re-signs a copy of the original DMG using `native/desktop/resign-macos.mjs`, which
shares the fresh-build signing policy. QEMU resource checksums and its hypervisor
entitlement were verified unchanged. On an Apple M4 running macOS 26.6.2, the
installed app opened through LaunchServices without a debugger and displayed a
window. QEMU reported `HARDWARE_ACCELERATOR_AVAILABLE hvf`; the actual two-boot
guest integration, terminal shutdown, folder sharing, disk growth, resize and
native full-screen checks passed. Bidirectional Unicode clipboard checks also
passed after explicitly focusing the automated-test window.

Repaired DMG SHA-256:
`7f8cf242ec863314e319083842b363efeabdc09bde85f887ca1df854fbb503ee`.

The pending hosted run `48380443513` was cancelled; subsequent validation and DMG
production used the physical Mac instead of additional GitHub Actions quota.

The final physical-M4 interaction run passed host-to-guest paste, guest-to-host
copy, clipboard opt-out and real xfwm4 window dragging with the full XFCE desktop.
The inspected exposed region repainted in 72 ms after release, with 36 display
updates during the 935 ms input sequence (not a general FPS benchmark). The
interactive-host test explicitly focuses its own window and keeps it windowed
so native full-screen transitions cannot hide the controls used by automation.
Native full screen is covered separately by the two-boot desktop test.

## Physical-Mac LAN bridge

On 2026-12-09, the bundled socket_vmnet bridge passed on the same Apple M4 and
macOS 26.6.2, using its physical Wi-Fi interface. The administrator request was
issued from the normally launched application; a direct SSH-launched request
could not display the authorization dialog. The installed launch daemon runs
as root; QEMU was verified to remain under the normal user account.

The guest received its own router DHCP address. Host-to-guest and guest-to-host
1 MiB transfers passed SHA-256 checks, alongside shared folders and VNC.
The original HTTPS check was not bound to the LAN interface and therefore did
not prove bridge internet connectivity: the management NIC could supply IPv6
connectivity. A subsequent check on the user's session found LAN IPv4 internet
unreachable despite DHCP and Mac/guest connectivity. The test now requires
IPv4 HTTPS explicitly bound to the LAN NIC. Outbound bridged connectivity on
this Wi-Fi network remains unresolved; do not treat the earlier result as a
successful end-to-end bridge internet test. A temporary preferred NAT route
restored internet access in the live session without removing its LAN address.
The same persistent disk subsequently booted successfully in NAT mode. The GUI
test selected the bridge and passed two boots with a stable MAC/address, native
full screen, resize, folder sharing, persistence, zram changes and disk growth.
The full-desktop interaction test also passed bidirectional Unicode clipboard,
clipboard opt-out and real window dragging: the exposed region repainted in
71 ms after release, with 36 updates during 985 ms of input. This is a specific
interaction measurement, not a general FPS benchmark.

Eight configuration/bridge unit tests and twelve SDK network tests passed;
desktop TypeScript/build checks and the separate two-boot NAT integration passed.
The service's reboot configuration is installed through launchd; a physical
host reboot was not performed. DHCP behavior on other access points remains
dependent on their network policy. This Mac-only addition was built and tested
locally without consuming GitHub Actions quota.

LAN-enabled DMG SHA-256:
`1ff7d43fac6650f53cea64e1fd3f5db3f489db0029874e344d13f3b64c4820dc`.

## Desktop input and storage preferences

On the physical M4, a real GTK entry accepted the macOS US International
dead-tilde DOM sequence followed by Space (`~`) and by `a` (`ã`), as well as
an ordinary literal tilde. This checks delivery through VNC into the guest;
the dead-key events are synthesized, not generated by a physical key press.
Clipboard in both directions, clipboard opt-out, and real XFCE dragging passed
in the same run. The test supplies an explicit DOM Meta release because
Electron's synthetic Mac shortcut does not deliver that release consistently.

The storage preferences test passed application relaunch, canceled selection,
an unavailable folder, explicit return to a temporary session, and preservation
of the original folder contents. The two-boot guest integration also passed.
The two-boot desktop test verified that XFCE's launcher process runs in
`/home/user`, that storage is restored without reopening the folder picker,
and that fullscreen, resize, sharing, persistence and disk growth still work.
The packaged application's storage-preference test passed as well.

## Native desktop sound

On the physical Apple M4, the audio migration upgraded a copy of the older
template, detected the HDA output device in Debian, and started PulseAudio.
Playback through PulseAudio/HDA reached QEMU's WAV backend as non-silent PCM.
The refreshed packaged template reproduced a 440 Hz test tone at approximately
439.53 Hz in the captured host output. A second boot using CoreAudio completed
playback and shutdown without audio initialization errors. Physical speaker
output was not independently recorded, and this was not a YouTube browser test.

The audio-enabled package also passed two-boot guest and desktop integration,
terminal shutdown, disk growth, zram, folders, home-directory inheritance,
remembered storage, native fullscreen, bidirectional clipboard, dead-tilde input,
and real XFCE window dragging. Nine configuration/network unit tests and the
desktop TypeScript/build checks passed. Windows DirectSound selection is covered
by configuration tests; physical Windows audio was not validated in this update.

Audio-enabled Mac DMG SHA-256:
`b2b83cf07439bc1eb7d00d5e828051e4ec38d47b520c2f27710afcd0c57943de`.

The user's stopped persistent installation was also upgraded using its existing
disk and identity. PulseAudio reported the hardware `alsa_output` stereo sink,
and the guest completed a clean shutdown after the upgrade.
