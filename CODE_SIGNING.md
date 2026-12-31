# Code signing policy

## Build provenance

Release installers are built from the launcher source in this repository by the GitHub Actions workflow in .github/workflows/launcher-build.yml. LaunchServer dispatches platform builds. The workflow checks out this repository, builds the installer, and uploads the output to LaunchServer.

## Roles

- **Authors and maintainers:** TheWzer
- **Reviewers:** TheWzer. Changes proposed by other contributors must be reviewed before merge.
- **Release approver:** TheWzer. Each external signing request must be reviewed and approved before submission.

## SignPath status

The project is preparing an application to the SignPath Foundation. No SignPath certificate is currently used and no installer is claimed to be SignPath-signed. If accepted, the published attribution will read: “Free code signing provided by SignPath.io, certificate by SignPath Foundation”.

The updater's minisign key only authenticates Lumine.li Launcher self-update payloads. It is not a Windows Authenticode certificate and does not assert a Windows publisher identity.
