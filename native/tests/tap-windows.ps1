# SPDX-License-Identifier: MIT
# Copyright (C) 2026 cnmoro
# Only GitHub's disposable Windows runner: never bridge its physical NIC.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'Run this driver-installing test only on a disposable GitHub Actions runner' }
if (Test-Path "$env:ProgramFiles\OpenVPN") { throw 'Refusing to alter a pre-existing OpenVPN installation' }
$before = @(Get-CimInstance Win32_NetworkAdapter | Where-Object ServiceName -eq 'tap0901' | ForEach-Object GUID)
$installer = Join-Path $env:RUNNER_TEMP 'unkernel-ci-tap.msi'
Invoke-WebRequest 'https://build.openvpn.net/downloads/releases/OpenVPN-2.7.10-I001-amd64.msi' -OutFile $installer
if ((Get-FileHash $installer -Algorithm SHA256).Hash -ne '77b20c83628280422ca04d8979ff61e5871592283231b258eec63afd1e8f3bc3') { throw 'OpenVPN installer checksum mismatch' }
if ((Get-AuthenticodeSignature $installer).Status -ne 'Valid') { throw 'OpenVPN installer signature is invalid' }
$installed = $false
try {
    $result = Start-Process msiexec.exe -ArgumentList @('/i', "`"$installer`"", '/qn', '/norestart', 'ADDLOCAL=Drivers,Drivers.TAPWindows6') -PassThru -Wait
    if ($result.ExitCode -notin @(0,3010)) { throw "TAP installation failed: $($result.ExitCode)" }
    $installed = $true
    $adapters = @(Get-CimInstance Win32_NetworkAdapter | Where-Object { $_.ServiceName -eq 'tap0901' -and $_.GUID -notin $before })
    if ($adapters.Count -ne 1) { throw "Expected one newly installed TAP adapter, found $($adapters.Count)" }
    $adapter = $adapters[0]
    # Keep only this isolated test NIC connected while assigning its static
    # host address. Never modify a physical adapter or its DHCP/default route.
    Set-NetAdapterAdvancedProperty -Name $adapter.NetConnectionID -RegistryKeyword MediaStatus -RegistryValue '1'
    Set-NetIPInterface -InterfaceIndex $adapter.InterfaceIndex -AddressFamily IPv4 -Dhcp Disabled -PolicyStore ActiveStore
    New-NetIPAddress -InterfaceIndex $adapter.InterfaceIndex -IPAddress 192.0.2.1 -PrefixLength 24 -AddressFamily IPv4 -PolicyStore ActiveStore | Out-Null
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        if (Get-NetIPAddress -InterfaceIndex $adapter.InterfaceIndex -AddressFamily IPv4 | Where-Object { $_.IPAddress -eq '192.0.2.1' -and $_.AddressState -eq 'Preferred' }) { break }
        Start-Sleep -Milliseconds 500
    }
    New-NetFirewallRule -Name 'Unkernel-CI-TAP' -DisplayName 'Unkernel CI isolated TAP TCP' -Direction Inbound -Action Allow -Protocol TCP -InterfaceAlias $adapter.NetConnectionID -LocalAddress 192.0.2.1 -RemoteAddress 192.0.2.2 | Out-Null
    if ($env:KW_QEMU_RESOURCES) { $env:NATIVE_TAP_DHCP = '1' }
    if ($env:NATIVE_TAP_DHCP -eq '1') { New-NetFirewallRule -Name 'Unkernel-CI-TAP-DHCP' -DisplayName 'Unkernel CI isolated TAP DHCP' -Direction Inbound -Action Allow -Protocol UDP -InterfaceAlias $adapter.NetConnectionID -LocalPort 67 | Out-Null }
    $env:NATIVE_TAP = $adapter.GUID
    node native/tests/tap.ts
    if ($LASTEXITCODE -ne 0) { throw 'TAP integration failed' }
} finally {
    Remove-NetFirewallRule -Name 'Unkernel-CI-TAP' -ErrorAction SilentlyContinue
    Remove-NetFirewallRule -Name 'Unkernel-CI-TAP-DHCP' -ErrorAction SilentlyContinue
    if ($installed) { Start-Process msiexec.exe -ArgumentList @('/x', "`"$installer`"", '/qn', '/norestart') -Wait }
}
