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
