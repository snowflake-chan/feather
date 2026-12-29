# Feather shell release

Use the matching CLI and SDK sources with these scripts, Go 1.22+, Node 22.22–22.x, pnpm 10.15.0, tar and shasum. Supply the trusted Boxie feed directory containing feather.tgz and pnpm-lock.yaml. Use a fresh output directory.

```sh
version=$(node -p "require('./package.json').version")
sh scripts/build-installer.sh ../boxie/build/production-feed/feather/$version .cache/feather-$version
sh tests/install.sh .cache/feather-$version
```

The root package.json version drives the CLI, daemon, engine default and installer. Supply a runtime built from the same checkout. The builder verifies the package version and lock integrity, installs frozen dependencies with scripts disabled and packages the prebuilt Node ABI 127 modules. Legacy 0.1.1 metadata and display strings are corrected only in staging. Existing feeds retain their original runtime behavior. Review native modules and official Node checksums before release.

Run the smoke test on Apple Silicon and glibc Linux arm64 and x86_64 before release. It leaves a temporary HOME for inspection. Also check a machine without Node. Check redistribution licenses and verify the source of the installer. The installer pins the SHA256 of SHA256SUMS, which covers runtime.tgz and three CLI binaries. The script itself must come from a trusted channel.

Attach all six generated files together to the v$version GitHub release without replacing the existing npm tarball. Verify the public downloads before changing Quick Start to the following command. No upload is part of the build.

```sh
curl -fsSL https://github.com/snowflake-chan/feather/releases/download/v$version/install.sh | sh
```

FEATHER_RELEASE_BASE overrides the asset directory for testing. FEATHER_PREFIX defaults to ~/.local/feather. The installer atomically switches its bin symlink after validation. Older release directories remain available for running processes. If a reused Node installation is removed, rerun the installer. Stop and restart featherd to use an updated runtime.
