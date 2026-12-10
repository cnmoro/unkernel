# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
FROM debian:trixie
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 qemu-system-arm qemu-utils qemu-efi-aarch64 ovmf cloud-image-utils openssh-client ca-certificates curl python3 && rm -rf /var/lib/apt/lists/*
