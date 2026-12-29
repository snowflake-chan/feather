# Feather releases

Use Node 22.22–22.x, pnpm 10.15.0, Go 1.22+, npm, tar and shasum. Run from the Feather root with a fresh output directory.

```sh
pnpm install --frozen-lockfile
version=$(node -p "require('./package.json').version")
sh scripts/build-installer.sh .cache/feather-$version
sh tests/install.sh .cache/feather-$version
```

The builder runs `pnpm build`, packs the workspace runtime as `@snowflake-chan/feather` and generates a standalone lock for that tarball. It seeds pnpm with the repository lock's resolutions and installs the generated lock frozen with scripts disabled. It checks prebuilt Node ABI 127 modules before creating runtime.tgz. Run tests after building because the daemon build replaces dist.

## GitHub Actions

All jobs run on Ubuntu x64. CI builds and runs `pnpm test` including the Go SDK and CLI on branch pushes and PRs. Install smoke runs on PRs, manual dispatch and during Release. A fresh runner verifies checksums, installs, starts a demo, checks HTTP health, repeats installation, rejects a corrupted CLI and stops the instance. A second install uses the real systemd user manager and checks enablement and restart. Only run tests/install-systemd.sh on a disposable GitHub runner.

Release on a branch builds and tests the downloadable `feather-release` artifact. Pushing a tag matching `v<package.json version>` or manually dispatching on that tag also creates a GitHub Release after CI and smoke pass. Linux arm64 and macOS arm64 binaries are cross-compiled. Verify those hosts separately.

Use the files from the same successful run for distribution. SHA256SUMS covers the npm tarball, standalone lock, runtime.tgz and three CLI binaries. The installer pins the digest of SHA256SUMS. Obtain install.sh from a trusted channel.

- For npm, publish the existing `feather.tgz` with `npm publish ./feather.tgz --access public`.
- For Boxie release.mjs, set `FEATHER_VERSION`, `FEATHER_ARCHIVE` and `FEATHER_LOCK` to the matching version and absolute paths to feather.tgz and pnpm-lock.yaml.
- npm, R2 and Hub deployment remain manual. Check redistribution licenses and official Node checksums before publication.

Upload SHA256SUMS, runtime.tgz and the three CLI binaries to the boxie-releases R2 bucket under `feather/$version/`. Check the downloads at `https://dl.fe.createbetter.fun/feather/$version/` before copying the generated install.sh to Feather Hub's apps/web/static directory and deploying Pages. The build itself does not upload files.

```sh
curl -fsSL https://fe.createbetter.fun/install.sh | sh
```

`FEATHER_RELEASE_BASE` overrides the asset directory for testing. `FEATHER_PREFIX` defaults to ~/.local/feather. The installer switches its bin symlink after validation. It starts a per-user service at login and restarts it on upgrade. Set `FEATHER_AUTOSTART=0` for a files-only installation.

Linux uses `systemctl --user` and the featherd.service unit. Disable with `systemctl --user disable --now featherd.service`. Running after logout depends on the machine's user session policy. macOS uses ~/Library/LaunchAgents/fun.createbetter.fe.featherd.plist. To disable it, run `launchctl bootout gui/$(id -u)/fun.createbetter.fe.featherd` and move the plist out of LaunchAgents.

The installer adds the bin directory to PATH for new shell sessions. Set `FEATHER_MODIFY_PATH=0` to leave shell configuration unchanged.
