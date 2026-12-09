# Native Android software display

`../android-kernel.sh` builds in an isolated Linux worktree. It does not patch
the kernel used by the hosted browser version.

Android's minigbm opens a DRM render node even for a virtio device without 3D
capabilities. Linux normally rejects its dumb-buffer create/map/destroy ioctls
there with EACCES, leaving SurfaceFlinger unable to allocate its display buffers.
`drm-software-render.patch` permits those per-resource operations on render nodes,
following the [Android kernel compatibility change](https://android.xilinx.googlesource.com/kernel/common-patches/+/5440ac938e6a4056697f188a40679ff17eef9b60/android-mainline/ANDROID-Allow-DRM_IOCTL_MODE_-_DUMB-for-render-clients.patch).
It does not allow modesetting or grant DRM master access to render clients.

The host implements virtio-gpu 2D. Android's software renderer generates pixels;
no host VirGL, Vulkan or hardware graphics acceleration is advertised. Display
frames and PCM playback use the authenticated desktop bridge. Camera/microphone,
USB and Bluetooth passthrough are unavailable.
