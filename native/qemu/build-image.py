#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 cnmoro
"""Provision a conventional Debian image using QEMU, with isolated build keys."""
import argparse, hashlib, json, os, pathlib, shutil, subprocess, time, urllib.request
p = argparse.ArgumentParser(); p.add_argument('arch', choices=['amd64','arm64']); p.add_argument('--output', required=True); a=p.parse_args()
out=pathlib.Path(a.output).resolve(); out.mkdir(parents=True, exist_ok=True)
source=json.loads((pathlib.Path(__file__).parent/'images.json').read_text())[a.arch]
base=out/'cloud.qcow2'
if not base.exists():
    with urllib.request.urlopen(source['url']) as response, open(str(base)+'.partial','wb') as f: shutil.copyfileobj(response,f)
    os.replace(str(base)+'.partial',base)
with open(base,'rb') as f: actual=hashlib.file_digest(f,'sha512').hexdigest()
if actual!=source['sha512']: raise RuntimeError('Debian image checksum mismatch')
image=out/'building.qcow2'
if image.exists(): raise RuntimeError('Refusing to replace an existing build disk')
subprocess.run(['qemu-img','convert','-O','qcow2',str(base),str(image)],check=True)
subprocess.run(['qemu-img','resize',str(image),'12G'],check=True)
key=out/'build-key'
subprocess.run(['ssh-keygen','-q','-t','ed25519','-N','','-f',str(key)],check=True)
config={'users':[{'name':'user','groups':'sudo','shell':'/bin/bash','sudo':'ALL=(ALL) NOPASSWD:ALL','lock_passwd':True,'ssh_authorized_keys':[pathlib.Path(str(key)+'.pub').read_text().strip()]}], 'ssh_pwauth':False, 'write_files':[{'path':'/root/unkernel-setup.sh','permissions':'0700','content':(pathlib.Path(__file__).parent/'guest/setup.sh').read_text()}], 'runcmd':[['/bin/sh','/root/unkernel-setup.sh']]}
(out/'user-data').write_text('#cloud-config\n'+json.dumps(config)); (out/'meta-data').write_text('instance-id: unkernel-image-build\nlocal-hostname: unkernel\n')
subprocess.run(['cloud-localds',str(out/'seed.img'),str(out/'user-data'),str(out/'meta-data')],check=True)
# TCG here is an explicit image-build tool, never a silent runtime fallback.
args=['qemu-system-x86_64','-machine','q35','-cpu','max'] if a.arch=='amd64' else ['qemu-system-aarch64','-machine','virt','-cpu','max','-bios','/usr/share/qemu-efi-aarch64/QEMU_EFI.fd']
args+=['-accel','tcg,thread=multi','-smp','4','-m','4096','-display','none','-serial','file:'+str(out/'serial.log'),'-monitor','stdio','-drive',f'file={image},format=qcow2,if=virtio,discard=unmap','-drive',f'file={out / "seed.img"},format=raw,if=virtio,readonly=on','-netdev','user,id=net,hostfwd=tcp:127.0.0.1:2222-:22','-device','virtio-net-pci,netdev=net']
log=open(out/'qemu.log','wb'); vm=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=log,stderr=log)
ssh=['ssh','-o','StrictHostKeyChecking=accept-new','-o','UserKnownHostsFile='+str(out/'known-hosts'),'-o','ConnectTimeout=3','-o','BatchMode=yes','-p','2222','-i',str(key),'user@127.0.0.1']
try:
    deadline=time.monotonic()+3600
    while time.monotonic()<deadline:
        if vm.poll() is not None: raise RuntimeError('QEMU exited; inspect qemu.log')
        r=subprocess.run(ssh+['test -f /var/lib/unkernel-image-ready'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if r.returncode==0: break
        failed=subprocess.run(ssh+['test -f /var/lib/cloud/instance/boot-finished'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        if failed.returncode==0: raise RuntimeError('Cloud-init completed without the provision marker; inspect serial.log')
        time.sleep(5)
    else: raise RuntimeError('Guest provisioning timed out; inspect serial.log')
    # Remove all build credentials, identifiers and cloud-init state before publication.
    clean='sudo rm -f /home/user/.ssh/authorized_keys /etc/ssh/ssh_host_* /root/unkernel-setup.sh; sudo cloud-init clean --logs --machine-id --seed; sudo fstrim /; sudo sync; sudo systemctl poweroff'
    subprocess.run(ssh+[clean],timeout=60)
    vm.wait(timeout=120)
    if vm.returncode: raise RuntimeError('Image build did not shut down cleanly')
    subprocess.run(['qemu-img','check',str(image)],check=True)
    subprocess.run(['qemu-img','convert','-c','-O','qcow2',str(image),str(out/'debian.qcow2')],check=True)
    (out/'image.json').write_text(json.dumps({'arch':a.arch,'source':source,'schema':1},indent=2))
    print('QEMU_DEBIAN_IMAGE_READY',a.arch,flush=True)
finally:
    if vm.poll() is None: vm.kill(); vm.wait()
    log.close()
    for name in ['build-key','build-key.pub','seed.img','user-data','meta-data','known-hosts']: (out/name).unlink(missing_ok=True)
