// SPDX-License-Identifier: MIT
// Copyright (C) 2026 cnmoro
// Shared by fresh packages and repair of existing development bundles.
export const macDevelopmentSigning = {
    identity: '-', identityValidation: false, preAutoEntitlements: false,
    preEmbedProvisioningProfile: false, continueOnError: false,
    // Ad-hoc identities have no Team ID. Keep hardened runtime and permit
    // bundled libraries without changing the host's security settings.
    optionsForFile: () => ({hardenedRuntime: true, entitlements: [
        'com.apple.security.cs.allow-jit', 'com.apple.security.cs.disable-library-validation'
    ]}),
    // These binaries are independently signed and checksummed; in particular,
    // QEMU must retain its hypervisor entitlement.
    ignore: file => /\/Contents\/Resources\/(qemu|native)\//.test(file)
};
