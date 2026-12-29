# Feather 0.1.2 shell release

Use the v0.1.2 CLI and SDK sources with these scripts, Go 1.22+, Node 22.22–22.x, pnpm 10.15.0, tar and shasum. Supply the trusted Boxie feed directory containing feather.tgz and pnpm-lock.yaml. Use a fresh output directory.

```sh
sh scripts/build-installer.sh ../boxie/build/production-feed/feather/0.1.2 .cache/feather-0.1.2
sh tests/install.sh .cache/feather-0.1.2
```

The builder checks the tarball against the lock, corrects stale 0.1.1 metadata in staging, installs frozen dependencies with scripts disabled and packages the prebuilt Node ABI 127 modules. It updates stale daemon and engine display version strings in the private copy and sets the CLI version via Go linker flags. No npm or Boxie artifacts are rewritten. For future versions review the lock correction, literal replacements, native modules and official Node checksums before changing versions.

Run the smoke test on Apple Silicon and glibc Linux arm64 and x86_64 before release. It leaves a temporary HOME for inspection. Also check a machine without Node. Check redistribution licenses and verify the source of the installer. The installer pins the SHA256 of SHA256SUMS, which covers runtime.tgz and three CLI binaries. The script itself must come from a trusted channel.

Attach all six generated files together to the v0.1.2 GitHub release without replacing the existing npm tarball. Verify the public downloads before changing Quick Start to the following command. No upload is part of the build.

```sh
curl -fsSL https://github.com/snowflake-chan/feather/releases/download/v0.1.2/install.sh | sh
```

FEATHER_RELEASE_BASE overrides the asset directory for testing. FEATHER_PREFIX defaults to ~/.local/feather. The installer atomically switches its bin symlink after validation. Older release directories remain available for running processes. If a reused Node installation is removed, rerun the installer. Stop and restart featherd to use an updated runtime.
