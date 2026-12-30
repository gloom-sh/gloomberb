# Installation

[Back to README](../README.md)

| | Terminal | Desktop app | How |
|---|---|---|---|
| **macOS**, Apple Silicon | Yes | Yes | [Script](#macos), Homebrew or disk image |
| **macOS**, Intel | Yes | No | [Script](#macos) |
| **Windows** | Yes | Yes | [PowerShell](#windows) or installer |
| **Linux**, x64 and ARM64 | Yes | No | [Script](#linux) |
| **Browser** | | | [term.gloom.sh](https://term.gloom.sh), nothing to install |

Then run `gloom`.

## macOS

```bash
curl -fsSL gloom.sh/install | bash
```

On Apple Silicon this installs `Gloom.app` and the `gloom` command. On an Intel Mac it installs the command only.

With Homebrew, on Apple Silicon:

```bash
brew install --cask gloom
```

Or [download the disk image](https://gloom.sh/download/desktop).

## Linux

```bash
curl -fsSL gloom.sh/install | bash
```

This installs `~/.local/bin/gloom`. Alpine also needs `apk add libstdc++`.

<details>
<summary>Install by hand</summary>

Download the binary, unpack it with `gunzip`, make it executable and put it on your `PATH` as `gloom`.

| | glibc | musl (Alpine) |
|---|---|---|
| x64 | [Download](https://github.com/gloom-sh/gloomberb/releases/latest/download/gloomberb-linux-x64.gz) | [Download](https://github.com/gloom-sh/gloomberb/releases/latest/download/gloomberb-linux-x64-musl.gz) |
| ARM64 | [Download](https://github.com/gloom-sh/gloomberb/releases/latest/download/gloomberb-linux-arm64.gz) | [Download](https://github.com/gloom-sh/gloomberb/releases/latest/download/gloomberb-linux-arm64-musl.gz) |

</details>

## Windows

**Desktop app:** [download the installer](https://github.com/gloom-sh/gloomberb/releases/latest/download/stable-win-x64-GloomSetup.exe). If Windows says it protected your PC, click **More info**, then **Run anyway**. If Smart App Control blocks it, use the [browser version](https://term.gloom.sh).

**Terminal only,** in PowerShell, without admin rights:

```powershell
irm https://gloom.sh/install.ps1 | iex
```

Open a new terminal afterwards so it finds `gloom`.

- **Indices** start with a caret, which needs quotes: `gloom quote '^GSPC'` in PowerShell, `"^GSPC"` in Command Prompt.
- **Charts** draw as text in Windows Terminal, which has no Kitty graphics. The desktop app draws them in full.
- **Versions:** tested on Windows 11 x64. ARM PCs run the same build through emulation. Windows 10 is untested.
- **WebView2** draws the desktop app. Windows 11 has it; on a PC without it, Gloom offers to install it.

**`error: interpreter executable "sh" not found in %PATH%`** when you run `gloom`, or `'"sh"' is not recognized as an internal or external command`: this is the Bun, npm or pnpm package, which needs `sh`. To fix it:

1. Remove the package with what installed it: `bun remove -g @gloom-sh/terminal`, `npm uninstall -g @gloom-sh/terminal` or `pnpm remove -g @gloom-sh/terminal` (Yarn: `yarn global remove @gloom-sh/terminal`). If you installed it as `gloomberb`, use that name.
2. Run the PowerShell script above, then open a new terminal.

Your settings and data stay: both installs keep them in `%USERPROFILE%\.gloomberb`, or in `.gloomberb` in your `HOME` if you have set that variable.

## Bun or npm

With [Bun](https://bun.sh) installed, on macOS or Linux:

```bash
bun install -g @gloom-sh/terminal
```

`npm install -g @gloom-sh/terminal` works too, but the command still runs on Bun, so Bun must be installed.

On Windows, use the [PowerShell script](#windows). The package's command needs `sh` there, which [Git for Windows](https://git-scm.com/download/win) has in `C:\Program Files\Git\bin`: add that folder to your `PATH`.

## Updates

| Installed with | Updates |
|---|---|
| Script, installer or disk image | Downloads by itself. The desktop app installs when you close it or press **Restart**, the terminal at its next start. |
| Homebrew | `brew upgrade --cask gloom` |
| Bun or npm | Run the install command again. On Windows, run the [PowerShell script](#windows), then remove the package |

For early builds, run **Release Channel** in the command bar and pick nightly. They get fixes first and can break.

## Uninstall

| Installed with | Remove |
|---|---|
| Script | Delete `~/.local/bin/gloom`, `~/.local/bin/gloomberb` and `/Applications/Gloom.app` |
| PowerShell | Delete `%USERPROFILE%\.local\bin\gloom.exe` |
| Windows installer | **Settings > Apps** |
| Homebrew | `brew uninstall --cask gloom` |
| Bun | `bun remove -g @gloom-sh/terminal` |

Your [data](#where-your-data-lives) stays until you delete its folder.

## Where your data lives

Everything is in `~/.gloomberb` (`%USERPROFILE%\.gloomberb` on Windows): settings, database, plugins and logs. `gloom version` prints the folder in use.

- **To move it,** move the folder and set `GLOOMBERB_HOME` to the new path.
- **On Linux,** a new install uses the XDG folders instead: `~/.config/gloomberb`, `~/.local/share/gloomberb` and `~/.cache/gloomberb`.
- **It can hold broker credentials** (in `config.json`). On macOS and Linux only your account can read it.

## Details

<details>
<summary>What the install script does</summary>

It downloads the latest [GitHub release](https://github.com/gloom-sh/gloomberb/releases/latest) and checks its SHA-256 against the checksum published beside it. If they differ it installs nothing. This catches a corrupt download, not a compromised release. To check who built a file, run `gh attestation verify <file> --repo gloom-sh/gloomberb`.

Both installers use the version in GitHub’s checksum redirect for the entire install. If the GitHub archive download fails or stays below 300,000 bytes per second for 10 seconds, they retry the same file at `https://downloads.gloom.sh/<tag>/<file>`. If the mirror download fails, they try GitHub once more. Both retries allow slow downloads but time out after 10 seconds without progress. Only GitHub supplies the checksum. A missing checksum or a mismatch stops the installation.

The [shell script](../scripts/install.sh) needs `curl` or `wget`, `gzip`, and `sha256sum` or `shasum`. It asks for `sudo` only when a folder is not writable. `GLOOM_INSTALL_DIR` changes where the command goes, and `GLOOM_APP_DIR` where the Mac app goes. There is also a [PowerShell script](../scripts/install.ps1).

If another program already owns the name `gloom` or `Gloom.app`, it is left alone and Gloom installs as `gloomberb` or `Gloomberb.app`.

</details>

<details>
<summary>First start and Git</summary>

Gloom uses Git to download the [official plugins](../PLUGINS.md#official-plugins-that-need-git) you select during setup. Downloads run in the background. If you quit during setup or a download times out, Gloom tries the remaining selections at the next launch. You can also retry from the Plugins pane (`PL`) without restarting. Run `gloom doctor` to check for missing plugins. On Windows, install [Git for Windows](https://git-scm.com/download/win).

</details>

<details>
<summary>Older computers and older installs</summary>

On x64, Gloom needs a processor with SSE4.2: Intel from 2008, AMD from 2011, and Intel Macs from 2013.

Before 0.18.4 the command was called `gloomberb`. That name still works everywhere except the PowerShell install.

</details>
