#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
"""Build an unsigned, per-user Windows installer from an already packaged app."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def quoted(value):
    return '"' + str(value).replace('$', '$$').replace('"', '$\\"') + '"'


def build(package, output, makensis):
    package, output = Path(package).resolve(), Path(output).resolve()
    if not (package / 'unkernel-desktop.exe').is_file():
        raise ValueError('Package directory must contain unkernel-desktop.exe')
    if package == output or package in output.parents:
        raise ValueError('Installer output must be outside the input package')
    if output.exists():
        raise FileExistsError(output)
    files, directories = [], []
    for item in sorted(package.rglob('*')):
        if item.is_symlink():
            raise ValueError(f'Unexpected package symlink: {item}')
        relative = str(item.relative_to(package)).replace('/', '\\')
        if item.is_file():
            files.append(relative)
        elif item.is_dir():
            directories.append(relative)
    # Enumerate installed files instead of recursively deleting the install
    # directory: an untracked persistent disk must survive uninstallation.
    removals = '\n'.join('  Delete "$INSTDIR\\' + f.replace('$', '$$') + '"' for f in files)
    removals += '\n' + '\n'.join('  RMDir "$INSTDIR\\' + d.replace('$', '$$') + '"' for d in sorted(directories, key=lambda d: d.count('\\'), reverse=True))
    script = f'''
Unicode true
Target x86-unicode
SetCompressor /SOLID lzma
!include "x64.nsh"
Function .onInit
  ${{IfNot}} ${{RunningX64}}
    MessageBox MB_ICONSTOP "Unkernel Desktop requires 64-bit Windows."
    Abort
  ${{EndIf}}
  SetRegView 64
FunctionEnd
Name "Unkernel Desktop (development)"
OutFile {quoted(output)}
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\\Programs\\Unkernel Desktop"
InstallDirRegKey HKCU "Software\\cnmoro\\Unkernel Desktop" "InstallDir"
VIProductVersion "0.1.0.0"
VIAddVersionKey "ProductName" "Unkernel Desktop"
VIAddVersionKey "FileDescription" "Unkernel Desktop development installer"
VIAddVersionKey "FileVersion" "0.1.0"
VIAddVersionKey "LegalCopyright" "cnmoro and Unkernel contributors"
Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
Section
  SetShellVarContext current
  SetRegView 64
  SetOutPath "$INSTDIR"
  File /r {quoted(str(package) + os.sep + '*')}
  WriteUninstaller "$INSTDIR\\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\\Unkernel Desktop"
  CreateShortcut "$SMPROGRAMS\\Unkernel Desktop\\Unkernel Desktop.lnk" "$INSTDIR\\unkernel-desktop.exe"
  CreateShortcut "$SMPROGRAMS\\Unkernel Desktop\\Uninstall.lnk" "$INSTDIR\\Uninstall.exe"
  WriteRegStr HKCU "Software\\cnmoro\\Unkernel Desktop" "InstallDir" "$INSTDIR"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop" "DisplayName" "Unkernel Desktop (development)"
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop" "UninstallString" '$\\"$INSTDIR\\Uninstall.exe$\\"'
  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop" "Publisher" "cnmoro"
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop" "NoModify" 1
  WriteRegDWORD HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop" "NoRepair" 1
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
{removals}
  Delete "$INSTDIR\\Uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\\Unkernel Desktop\\Unkernel Desktop.lnk"
  Delete "$SMPROGRAMS\\Unkernel Desktop\\Uninstall.lnk"
  RMDir "$SMPROGRAMS\\Unkernel Desktop"
  DeleteRegKey HKCU "Software\\cnmoro\\Unkernel Desktop"
  DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\UnkernelDesktop"
SectionEnd
'''
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='unkernel-installer-') as temp:
        source = Path(temp) / 'installer.nsi'
        source.write_text(script, encoding='utf-8')
        subprocess.run([makensis, str(source)], check=True)
    print(output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package')
    parser.add_argument('output')
    parser.add_argument('--makensis', default=os.environ.get('MAKENSIS', 'makensis'))
    args = parser.parse_args()
    build(args.package, args.output, args.makensis)
