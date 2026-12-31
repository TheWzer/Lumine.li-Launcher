# Lumine.li Launcher

Tauri desktop launcher for the Lumine.li Minecraft community. The Rust client provides account sign-in, profile selection, Minecraft file installation and repair, optional profile files, file verification, server status, and launcher update checks. The LaunchServer backend is maintained and deployed separately from this repository.

## Build

Install the prerequisites for Tauri 2 and Rust, then build from the src-tauri directory:

    cargo tauri build --ci

GitHub Actions builds Linux, Windows, Apple Silicon macOS, and Intel macOS installers from this repository. LaunchServer dispatches the workflow and receives the published artifacts. The workflow source is in .github/workflows/launcher-build.yml.

## Automatic updates

Tauri updater artifacts must be signed with the project's minisign updater key. Keep the private key in a secure password manager and add its contents to GitHub Actions as the `TAURI_SIGNING_PRIVATE_KEY` repository secret. Never commit or share the private key. The matching public key is embedded in `src-tauri/tauri.conf.json`; update releases are installed only after signature verification. Existing installs need one manual upgrade to a build containing the updater before they can self-update.

The Tauri updater signature verifies update integrity and origin for this application; it is not a Windows Authenticode certificate and does not by itself remove Microsoft SmartScreen warnings. Public release builds also require the GitHub Actions secret `TAURI_SIGNING_PRIVATE_KEY` for the private minisign key stored locally at `~/.tauri/lumine-launcher-updater.key`. The update key is separate from any future SignPath or Windows publisher certificate.

## Privacy

See PRIVACY.md for account, HWID, update, game-file, and server-status data handled by the launcher. Windows installers also display the installer privacy notice before installation.

## Code signing policy

See CODE_SIGNING.md for build provenance and release approval roles. GitHub Actions produces release artifacts from this source. The project is preparing a SignPath Foundation application; builds are not currently signed by SignPath.

## License

The launcher is licensed under the MIT License (LICENSE).
