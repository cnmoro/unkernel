#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends tigervnc-standalone-server tigervnc-common xinit xauth x11-xserver-utils xfonts-base fonts-dejavu-core xfce4-session xfwm4 xfdesktop4 xfce4-panel xfce4-settings thunar xfce4-terminal adwaita-icon-theme dbus-x11 polkitd pkexec openssh-server sudo curl ca-certificates git build-essential python3 python3-venv python3-pip nano less procps iproute2 iputils-ping cloud-guest-utils e2fsprogs
apt-get install -y --no-install-recommends pulseaudio pulseaudio-utils alsa-utils pavucontrol xfce4-pulseaudio-plugin
usermod -aG audio user
cat > /usr/local/bin/unkernel-desktop <<'SCRIPT'
#!/bin/sh
set -eu
umask 077
touch "$XAUTHORITY"
xauth add :1 MIT-MAGIC-COOKIE-1 "$(mcookie)"
exec xinit /usr/bin/dbus-run-session /usr/local/bin/unkernel-xfce -- /usr/bin/Xtigervnc :1 -geometry 1280x800 -depth 24 -auth "$XAUTHORITY" -nolisten tcp -localhost -UseIPv6=0 -rfbport 5901 -SecurityTypes None -AcceptSetDesktopSize=1 -SendPrimary=0 -SetPrimary=0
SCRIPT
cat > /usr/local/bin/unkernel-xfce <<'SCRIPT'
#!/bin/sh
xsetroot -solid '#203041'
xfconf-query -c xfwm4 -p /general/use_compositing -n -t bool -s false
xfconf-query -c xfwm4 -p /general/box_move -n -t bool -s false
xfconf-query -c xfwm4 -p /general/box_resize -n -t bool -s false
exec startxfce4
SCRIPT
chmod 755 /usr/local/bin/unkernel-desktop /usr/local/bin/unkernel-xfce
cat > /etc/systemd/system/unkernel-desktop.service <<UNIT
[Unit]
Description=Unkernel Linux desktop
After=network.target
[Service]
User=user
WorkingDirectory=/home/user
SupplementaryGroups=audio
PAMName=login
RuntimeDirectory=unkernel-desktop
RuntimeDirectoryMode=0700
Environment=XDG_RUNTIME_DIR=/run/user/$(id -u user)
Environment=XAUTHORITY=/run/unkernel-desktop/Xauthority
ExecStart=/usr/local/bin/unkernel-desktop
KillMode=mixed
TimeoutStopSec=15
UNIT
# No disk-wide discard on every write: use scheduled TRIM and a clean-stop trim.
systemctl enable fstrim.timer
cat > /etc/systemd/system/unkernel-trim.service <<'UNIT'
[Unit]
Description=Reclaim unused virtual disk space on clean shutdown
After=local-fs.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/true
ExecStop=-/usr/sbin/fstrim /
TimeoutStopSec=60
[Install]
WantedBy=multi-user.target
UNIT
systemctl enable unkernel-trim.service
# Keys are supplied separately for each installation, never baked into a release.
cat > /etc/ssh/sshd_config.d/unkernel.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
GatewayPorts no
CONF
apt-get clean
rm -rf /var/lib/apt/lists/*
touch /var/lib/unkernel-image-ready
