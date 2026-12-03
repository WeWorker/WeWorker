# Verify a downloaded installer

Every WeWorker release publishes a `SHA256SUMS.txt` next to the installers. It lists one SHA-256 checksum per file, in the standard `sha256sum` format. Checking your download against it takes about a minute and tells you the file arrived intact and matches what the release published.

## Before you start

1. Open the [Releases page](https://github.com/WeWorker/WeWorker/releases) and pick the release you downloaded from.
2. Under **Assets**, download `SHA256SUMS.txt` into the same folder as the installer. Both files must sit together for the commands below.
3. Note the exact installer name, for example `WeWorker-1.2.0-win-x64.exe` or `WeWorker-1.2.0-mac-arm64.dmg`. The examples below use `1.2.0`; replace it with the version you downloaded. Never rename the file before checking it, because the checksum is matched by name.

## Windows (PowerShell)

Open PowerShell in the download folder (Shift + right-click the folder, **Open PowerShell window here**) and run:

```powershell
$file = "WeWorker-1.2.0-win-x64.exe"
Get-FileHash -Algorithm SHA256 $file
```

`Get-FileHash` prints the hash of your copy. Compare it by eye with the line for that file in `SHA256SUMS.txt`, or let PowerShell compare it for you:

```powershell
$file = "WeWorker-1.2.0-win-x64.exe"
$expected = (Select-String -Path .\SHA256SUMS.txt -SimpleMatch "  $file").Line.Split()[0]
(Get-FileHash -Algorithm SHA256 $file).Hash -eq $expected.ToUpper()
```

The last line prints `True` when the two hashes match. If it prints `False`, or `Select-String` finds nothing, the file name does not match the manifest: check that you did not rename the installer and that `SHA256SUMS.txt` belongs to the same release.

## macOS

Open Terminal in the download folder (`cd ~/Downloads` is where Safari saves files) and run:

```bash
shasum -a 256 WeWorker-1.2.0-mac-arm64.dmg
```

Compare the output with the matching line in `SHA256SUMS.txt`. To let `shasum` do the comparison:

```bash
grep "WeWorker-1.2.0-mac-arm64.dmg" SHA256SUMS.txt | shasum -a 256 -c
```

A good download prints `WeWorker-1.2.0-mac-arm64.dmg: OK`. A modified or truncated file prints `FAILED` and the command exits with a non-zero status.

## If the checksum does not match

- Download the installer again from the same release page. Interrupted downloads are the usual cause.
- Do not install the file while the checksums disagree.
- If a second download still fails, open an issue with the release tag, the file name and the hash you computed. Do not paste personal paths from your machine.
- `.blockmap` files and `latest*.yml` are also listed in `SHA256SUMS.txt`; they are used by the auto-updater and do not need checking by hand.

## What this proves and what it does not

A matching checksum proves the file is byte-for-byte what the release published. It does not prove the release itself is trustworthy: that rests on the signing and notarization status described in the Release notes, and on downloading from `github.com/WeWorker/WeWorker` rather than a mirror.
