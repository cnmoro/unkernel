# socket_vmnet

Unmodified source subset from https://github.com/lima-vm/socket_vmnet,
v1.2.2, commit `7160c755b3c298f02d8d5d1f1290c4d69a6f26fd`.
Apache-2.0; see LICENSE. Built by ../build-macos-network.mjs.

Only the network daemon runs as root. Its client executes QEMU as the normal
desktop user. Unkernel installs the daemon in a root-owned location and grants
the requesting user traversal of a private socket directory through a macOS ACL.
