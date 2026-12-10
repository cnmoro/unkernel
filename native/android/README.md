# Native Android software display

`../android-kernel.sh` builds in an isolated Linux worktree. It does not patch
the kernel used by the hosted browser version.

Android's minigbm opens a DRM render node even for a virtio device without 3D
capabilities. Linux normally rejects its dumb-buffer create/map/destroy ioctls
there with EACCES, leaving SurfaceFlinger unable to allocate its display buffers.
`drm-software-render.patch` permits those per-resource operations on render nodes,
following the [Android kernel compatibility change](https://android.xilinx.googlesource.com/kernel/common-patches/+/5440ac938e6a4056697f188a40679ff17eef9b60/android-mainline/ANDROID-Allow-DRM_IOCTL_MODE_-_DUMB-for-render-clients.patch).
It does not allow modesetting or grant DRM master access to render clients.

`drm-guest-blob-formats.patch` extends the Android kernel's RGBA framebuffer
support to guest-memory blobs. The standard `SET_SCANOUT_BLOB` command tells the
host the actual format, stride and offset. This avoids treating RGBA pixels as
BGRA or advertising a 3D renderer to obtain RGBA plane support.

`../android-base.sh` adds a native-only init configuration to a copy of the browser
initramfs. It defers the first-boot bulk dexopt batch with ART's `skip` filter;
runtime bytecode verification and later background optimization remain enabled.
See [ART's no-op filter](https://android.googlesource.com/platform/art/+/refs/heads/main/libartservice/service/java/com/android/server/art/model/DexoptParams.java).

The host implements virtio-gpu 2D. Android's software renderer generates pixels;
no host VirGL, Vulkan or hardware graphics acceleration is advertised. Display
frames and PCM playback use the authenticated desktop bridge. Camera/microphone,
USB and Bluetooth passthrough are unavailable.

## SwiftShader first-draw optimization

The native initramfs also overlays a copy of `vendor/lib64/hw/vulkan.pastel.so`.
The browser image and initramfs are preserved. `patch-swiftshader.py` accepts only
the SHA-256-pinned driver from the LineageOS 24.0-20261129 image and changes one
ARM64 instruction: the optimization-level getter returns zero. It preserves the
function's TLS initialization, stack handling, other pragma getter and ABI.
`swiftshader-quick-start.patch` records the equivalent source change to
[SwiftShader's Reactor pragma implementation](https://swiftshader.googlesource.com/SwiftShader/+/refs/heads/master/src/Reactor/Pragma.cpp).
Unknown driver versions fail the build and require a fresh review.

This is a startup/per-frame performance tradeoff. Shaders still compile and
execute; their expensive LLVM optimization passes are skipped. A sampled guest
thread dump showed Launcher3's main thread waiting for hardware-bitmap creation,
with its render worker in LLVM's instruction-combining pass. With the native
overlay, a warm interpreter session reached the launcher's first draw and drew
the full Settings interface. Cold boot, reboot and packaged-window checks remain
the acceptance criteria; a foreground activity or splash screen alone is not a
passing desktop test. This does not provide host GPU acceleration.

The investigation used the shipped ELF's `.gnu_debugdata` symbols and ARM64
disassembly, checked against upstream source and the guest thread dump. The
original driver's build ID is `95e0bad841a1591c3894184f21f746c4`; original and output
checksums are in the patch script. SwiftShader retains its upstream Apache-2.0
license; the image's existing notices and driver remain the source of the copy.

`native/android-base.sh` extracts the driver from the prepared Android image.
`KW_NATIVE_ANDROID_DISTRO` overrides that image path and `KW_NATIVE_EROFS_FSCK`
overrides the extraction tool. Their defaults use the Android build/source
directories, respecting `KW_ANDROID_BUILD` and `KW_ANDROID_SOURCE` respectively.
