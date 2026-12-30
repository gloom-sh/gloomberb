#!/bin/sh
main() {
  set -e

  REPO="gloom-sh/gloomberb"
  RELEASES="https://github.com/$REPO/releases"
  MIRROR="https://downloads.gloom.sh"
  MIN_BYTES_PER_SECOND=300000
  IDLE_SECONDS=10
  TAG=""
  INSTALL_DIR="${GLOOM_INSTALL_DIR:-${GLOOMBERB_INSTALL_DIR:-$HOME/.local/bin}}"
  APP_DIR="${GLOOM_APP_DIR:-${GLOOMBERB_APP_DIR:-/Applications}}"
  TMP_DIR="$(mktemp -d)"
  trap 'rm -rf "$TMP_DIR"' EXIT
  trap 'exit 1' HUP INT TERM

  # Detect platform
  OS="$(uname -s)"
  ARCH="$(uname -m)"

  case "$OS" in
    Darwin) os="darwin" ;;
    Linux)  os="linux" ;;
    # Git Bash, MSYS2 and Cygwin on Windows: the Windows build installs from PowerShell.
    MINGW*|MSYS*|CYGWIN*)
      echo "This script installs Gloom on macOS and Linux. On Windows, run this in PowerShell:" >&2
      echo "  irm https://gloom.sh/install.ps1 | iex" >&2
      echo "Or install the desktop app, which includes the gloom command: https://gloom.sh/download" >&2
      exit 1
      ;;
    *)
      echo "Unsupported OS: $OS" >&2
      exit 1
      ;;
  esac

  case "$ARCH" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64)  arch="x64" ;;
    *)
      echo "Unsupported architecture: $ARCH" >&2
      exit 1
      ;;
  esac

  # Alpine and other musl systems get the musl build. The glibc one cannot load
  # its render library there. ldd names its C library; without ldd, musl's
  # dynamic loader being there decides.
  variant=""
  if [ "$os" = "linux" ]; then
    case "$(ldd --version 2>&1 || true)" in
      *musl*) variant="-musl" ;;
      *GNU*|*GLIBC*|*glibc*) ;;
      *) for loader in /lib/ld-musl-*.so.1; do
           if [ -e "$loader" ]; then variant="-musl"; fi
         done ;;
    esac
  fi

  # The x64 build needs SSE4.2 and POPCNT (Intel Nehalem, AMD Bulldozer and
  # later). An older CPU would install a binary that dies with SIGILL at once.
  if [ "$os" = "linux" ] && [ "$arch" = "x64" ]; then
    cpu_flags="$(grep -m 1 '^flags' /proc/cpuinfo 2>/dev/null || true)"
    if [ -n "$cpu_flags" ]; then
      for flag in sse4_2 popcnt; do
        case " ${cpu_flags#*:} " in
          *" $flag "*) ;;
          *)
            echo "Error: Gloom needs an x64 CPU with SSE4.2 and POPCNT (Intel Nehalem, AMD Bulldozer or newer), and this one has no ${flag}. Nothing was installed." >&2
            exit 1
            ;;
        esac
      done
    fi
  fi

  # Apple Silicon shells under Rosetta report x86_64, and they still want the
  # arm64 build. Genuine Intel Macs keep x64 and get the terminal app, because
  # the desktop app bundle is published for Apple Silicon only.
  if [ "$os" = "darwin" ] && [ "$arch" = "x64" ]; then
    translated="$(sysctl -n sysctl.proc_translated 2>/dev/null || true)"
    has_arm64="$(sysctl -n hw.optional.arm64 2>/dev/null || true)"
    if [ "$translated" = "1" ] || [ "$has_arm64" = "1" ]; then
      arch="arm64"
    fi
  fi

  # curl has no idle timeout, and wget has no minimum speed option. Watch
  # the output file for the cases the downloader cannot handle itself.
  monitored_download() (
    mode="$1"
    dest="$2"
    shift 2
    # The failed primary may have left a partial archive at this path.
    : > "$dest" || return 1
    "$@" &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true; wait "$pid" || true; exit 1' HUP INT TERM
    previous=0
    ticks=0
    # Give short responses a chance to finish before polling once a second.
    if [ "$mode" = idle ]; then sleep 0.1; fi
    while kill -0 "$pid" 2>/dev/null; do
      sleep 1
      ticks=$((ticks + 1))
      if [ "$mode" = primary ] && [ "$ticks" -lt 10 ]; then continue; fi
      bytes="$(wc -c < "$dest")"
      if [ "$mode" = idle ]; then
        if [ "$bytes" -gt "$previous" ]; then ticks=0; fi
        previous="$bytes"
        if [ "$ticks" -lt "$IDLE_SECONDS" ]; then continue; fi
      elif [ "$((bytes - previous))" -ge "$((MIN_BYTES_PER_SECOND * 10))" ]; then
        previous="$bytes"
        ticks=0
        continue
      fi
      if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
        return 1
      fi
    done
    wait "$pid"
  )

  download_file() {
    url="$1"
    dest="$2"
    if command -v curl >/dev/null 2>&1; then
      # Flush even a single byte so each write resets the idle timer.
      monitored_download idle "$dest" curl -fSL --no-buffer --connect-timeout 10 --progress-bar "$url" -o "$dest"
    elif command -v wget >/dev/null 2>&1; then
      wget -q --connect-timeout=10 --dns-timeout=10 --read-timeout="$IDLE_SECONDS" --tries=1 --show-progress "$url" -O "$dest"
    else
      echo "Error: curl or wget required" >&2
      exit 1
    fi
  }

  # Only the archive may come from the mirror. DOWNLOAD_URL stays on GitHub
  # for verify_download, including when trying the old Mac bundle name.
  download_asset() {
    if command -v curl >/dev/null 2>&1; then
      if curl -fSL --connect-timeout 10 --progress-bar --speed-limit "$MIN_BYTES_PER_SECOND" --speed-time 10 "$DOWNLOAD_URL" -o "$1"; then
        return 0
      fi
    elif command -v wget >/dev/null 2>&1; then
      if monitored_download primary "$1" wget -q --connect-timeout=10 --dns-timeout=10 --tries=1 -O "$1" "$DOWNLOAD_URL"; then return 0; fi
    fi
    echo "GitHub download failed or was too slow. Trying the mirror for $ASSET." >&2
    if download_file "$MIRROR/$TAG/$ASSET" "$1.mirror"; then
      mv "$1.mirror" "$1"
      return
    fi
    echo "Mirror unavailable. Retrying GitHub without the speed limit." >&2
    download_file "$DOWNLOAD_URL" "$1"
  }

  # Read the first redirect only. The next one points at temporary storage.
  # Keep the tag even if the Mac needs the older bundle name or the CLI.
  select_asset() {
    ASSET="$1"
    if [ -z "$TAG" ]; then
      latest="$RELEASES/latest/download/$ASSET.sha256"
      if command -v curl >/dev/null 2>&1; then
        location="$(curl -fsSI --connect-timeout 10 --max-time 10 -o /dev/null -w '%{redirect_url}' "$latest")" || return 1
      elif command -v wget >/dev/null 2>&1; then
        # Stopping at the first redirect makes wget exit nonzero.
        wget --timeout=10 --tries=1 --spider -S --max-redirect=0 "$latest" 2>"$TMP_DIR/headers" || true
        location="$(awk 'tolower($1) == "location:" { sub(/\r$/, "", $2); print $2; exit }' "$TMP_DIR/headers")"
      else
        echo "Error: curl or wget required" >&2
        exit 1
      fi
      tag="${location#"$RELEASES/download/"}"
      tag="${tag%%/*}"
      if [ "$location" != "$RELEASES/download/$tag/$ASSET.sha256" ] ||
         ! printf '%s\n' "$tag" | grep -Eq '^v[0-9]+[.][0-9]+[.][0-9]+$'; then
        echo "Error: could not resolve the GitHub release for $ASSET." >&2
        return 1
      fi
      TAG="$tag"
    fi
    DOWNLOAD_URL="$RELEASES/download/$TAG/$ASSET"
  }

  # Nothing is installed unverified: a checksum that cannot be read, or that
  # does not match, stops the install.
  verify_download() {
    if ! download_file "${DOWNLOAD_URL}.sha256" "$TMP_DIR/checksum" 2>/dev/null; then
      echo "Error: could not read the SHA-256 checksum for ${ASSET} from ${DOWNLOAD_URL}.sha256. Nothing was installed." >&2
      echo "Try again in a minute, or download Gloom from https://gloom.sh/download" >&2
      exit 1
    fi
    expected="$(awk 'NR == 1 { print $1; exit }' "$TMP_DIR/checksum" | tr 'A-F' 'a-f')"
    if ! printf '%s\n' "$expected" | grep -Eq '^[[:xdigit:]]{64}$'; then
      echo "Error: ${DOWNLOAD_URL}.sha256 holds no SHA-256 checksum. Nothing was installed." >&2
      exit 1
    fi

    if command -v sha256sum >/dev/null 2>&1; then
      actual="$(sha256sum "$1" | awk '{ print $1 }')"
    elif command -v shasum >/dev/null 2>&1; then
      actual="$(shasum -a 256 "$1" | awk '{ print $1 }')"
    else
      echo "Error: sha256sum or shasum is required to verify this download." >&2
      exit 1
    fi
    if [ "$actual" != "$expected" ]; then
      echo "Error: SHA-256 mismatch for ${ASSET}. Nothing was installed." >&2
      exit 1
    fi
    echo "Verified SHA-256 for ${ASSET}."
  }

  install_file() {
    src="$1"
    dest="$2"
    dir="$(dirname "$dest")"
    mkdir -p "$dir" 2>/dev/null || true
    if [ -w "$dir" ]; then
      mv "$src" "$dest"
    else
      echo "Installing to ${dest} (requires sudo)..."
      sudo mkdir -p "$dir"
      sudo mv "$src" "$dest"
    fi
  }

  install_symlink() {
    target="$1"
    dest="$2"
    dir="$(dirname "$dest")"
    mkdir -p "$dir" 2>/dev/null || true
    if [ -w "$dir" ]; then
      ln -sfn "$target" "$dest"
    else
      echo "Linking ${dest} (requires sudo)..."
      sudo mkdir -p "$dir"
      sudo ln -sfn "$target" "$dest"
    fi
  }

  # A `gloom` already in the install folder is replaced only when it is ours:
  # a link into Gloom.app (Gloomberb.app before the rename) or to the
  # `gloomberb` beside it, or the binary this script installed, which it pairs
  # with a `gloomberb` link to it. Anything else is another program's command
  # and stays as it is.
  owns_command() {
    command_path="$1"
    command_dir="$(dirname "$command_path")"
    if [ -L "$command_path" ]; then
      case "$(readlink "$command_path")" in
        gloomberb|./gloomberb|"${command_dir}/gloomberb") return 0 ;;
        */Gloom.app/Contents/Resources/gloom|*/Gloom.app/Contents/Resources/gloomberb) return 0 ;;
        */Gloomberb.app/Contents/Resources/gloom|*/Gloomberb.app/Contents/Resources/gloomberb) return 0 ;;
        *) return 1 ;;
      esac
    fi
    [ -e "$command_path" ] || return 0
    [ -L "${command_dir}/gloomberb" ] && [ "$(readlink "${command_dir}/gloomberb")" = "gloom" ]
  }

  skip_command() {
    echo "Left $1 as it is: it belongs to another program. Use gloomberb to run Gloom."
    RUN_COMMAND="gloomberb"
  }

  # The bundle identifier in an app's Info.plist, empty when it has none.
  # PlistBuddy, on every Mac, reads binary plists too; elsewhere (the tests)
  # the XML one Electrobun writes is read as text.
  app_identifier() {
    plist="$1/Contents/Info.plist"
    [ -f "$plist" ] || return 0
    if [ -x /usr/libexec/PlistBuddy ]; then
      /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist" 2>/dev/null || true
      return 0
    fi
    awk '
      found && /<string>/ { sub(/.*<string>/, ""); sub(/<\/string>.*/, ""); print; exit }
      /<key>CFBundleIdentifier<\/key>/ {
        found = 1
        sub(/.*<key>CFBundleIdentifier<\/key>/, "")
        if ($0 ~ /<string>/) { sub(/.*<string>/, ""); sub(/<\/string>.*/, ""); print; exit }
      }
    ' "$plist"
  }

  # Whether the app at $1 is a build of Gloom, under either name and either
  # bundle identifier: the one it has carried, and the one it moves to.
  is_our_app() {
    case "$(app_identifier "$1")" in
      com.vincelwt.gloomberb|sh.gloom.desktop) return 0 ;;
      *) return 1 ;;
    esac
  }

  # Points a `gloom` or `gloomberb` link that leads into the old bundle at the
  # same file in the installed app, written the same way (absolute or
  # relative). Returns 1 when it leads there and its folder is not writable.
  relink_into_app() {
    old_link="$1"
    [ -L "$old_link" ] || return 0
    old_target="$(readlink "$old_link")"
    case "$old_target" in
      *Gloomberb.app/Contents/*) ;;
      *) return 0 ;;
    esac
    case "$old_target" in
      /*) old_absolute="$old_target" ;;
      *) old_absolute="$(dirname "$old_link")/${old_target}" ;;
    esac
    old_bundle="${old_absolute%%Gloomberb.app/Contents/*}Gloomberb.app"
    [ "$(cd "$old_bundle" 2>/dev/null && pwd -P)" = "$(cd "$legacy_app" && pwd -P)" ] || return 0
    [ -w "$(dirname "$old_link")" ] || return 1
    ln -sfn "${old_target%%Gloomberb.app/Contents/*}$(basename "$DEST_APP")/Contents/${old_target#*Gloomberb.app/Contents/}" "$old_link"
    echo "Pointed ${old_link} at ${DEST_APP}."
  }

  # Gloomberb.app is the app's name before the rename. Once Gloom.app is in,
  # a copy under the old name beside it goes, unless Homebrew installed that
  # one: Homebrew moves its own when it upgrades. The `gloom` and `gloomberb`
  # links into it move to Gloom.app first, in the folders the app itself looks
  # in; one in a folder this user cannot write keeps the old copy, and says so.
  remove_legacy_app() {
    legacy_app="${APP_DIR}/Gloomberb.app"
    [ "$DEST_APP" != "$legacy_app" ] || return 0
    [ -d "$legacy_app" ] || return 0
    is_our_app "$legacy_app" || return 0
    for brew_prefix in /opt/homebrew /usr/local; do
      if [ -d "${brew_prefix}/Caskroom/gloomberb" ]; then
        echo "Left ${legacy_app} to Homebrew, which installed it."
        return 0
      fi
    done
    stuck=""
    saved_ifs="$IFS"
    IFS=:
    for folder in "$INSTALL_DIR" "$HOME/.local/bin" "$HOME/bin" /opt/homebrew/bin /usr/local/bin $PATH; do
      IFS="$saved_ifs"
      [ -n "$folder" ] || continue
      for name in gloom gloomberb; do
        relink_into_app "${folder}/${name}" || stuck="${stuck} ${folder}/${name}"
      done
    done
    IFS="$saved_ifs"
    if [ -n "$stuck" ]; then
      echo "Kept ${legacy_app}, the app under its name before Gloom:${stuck} still lead into it, in a folder you cannot write."
      echo "Point them at ${DEST_APP}, then delete ${legacy_app}."
      return 0
    fi
    if [ -w "$APP_DIR" ]; then
      rm -rf "$legacy_app"
    else
      sudo rm -rf "$legacy_app"
    fi
    echo "Removed ${legacy_app}, the app under its name before Gloom."
  }

  install_macos_app() {
    # Releases from before the rename ship the app only as Gloomberb.app, and
    # this script is served from main, so it meets those too. Either way the
    # app goes in as Gloom.app. Both names are tried, the new one first.
    app_assets="stable-macos-arm64-Gloom.app.zip stable-macos-arm64-Gloomberb.app.zip"
    DEST_APP="${APP_DIR}/Gloom.app"
    DEST_CLI="${INSTALL_DIR}/gloom"
    # A Gloom.app that is not this app belongs to another program and stays.
    # This one goes in under its name before the rename, which it keeps: the
    # app takes the new name only when it is free.
    if [ -e "$DEST_APP" ] && ! is_our_app "$DEST_APP"; then
      echo "Left ${DEST_APP} as it is: it belongs to another app."
      DEST_APP="${APP_DIR}/Gloomberb.app"
      if [ -e "$DEST_APP" ] && ! is_our_app "$DEST_APP"; then
        echo "Error: ${APP_DIR}/Gloom.app and ${DEST_APP} both belong to other apps. Nothing was installed." >&2
        exit 1
      fi
    fi

    downloaded=""
    for app_asset in $app_assets; do
      select_asset "$app_asset" || continue
      ZIP_PATH="${TMP_DIR}/${ASSET}"
      echo "Downloading ${ASSET} from ${DOWNLOAD_URL}"
      if download_asset "$ZIP_PATH"; then
        downloaded=1
        break
      fi
      rm -f "$ZIP_PATH"
    done
    if [ -z "$downloaded" ]; then
      echo "Combined macOS app install is not available for the latest release yet."
      echo "Falling back to the standalone terminal command."
      install_standalone_cli
      return
    fi
    echo "Will install ${DEST_APP} and link ${DEST_CLI}."

    verify_download "$ZIP_PATH"

    echo "Extracting app..."
    if command -v ditto >/dev/null 2>&1; then
      ditto -x -k "$ZIP_PATH" "$TMP_DIR"
    else
      unzip -q "$ZIP_PATH" -d "$TMP_DIR"
    fi

    APP_PATH=""
    for bundle in Gloom.app Gloomberb.app; do
      if [ -d "${TMP_DIR}/${bundle}" ]; then
        APP_PATH="${TMP_DIR}/${bundle}"
        break
      fi
    done
    if [ -z "$APP_PATH" ]; then
      echo "Error: ${ASSET} did not contain the Gloom app" >&2
      exit 1
    fi

    echo "Installing Gloom to ${DEST_APP}..."
    mkdir -p "$APP_DIR" 2>/dev/null || true
    if [ -w "$APP_DIR" ]; then
      rm -rf "$DEST_APP"
      mv "$APP_PATH" "$DEST_APP"
    else
      echo "Installing app to ${APP_DIR} (requires sudo)..."
      sudo mkdir -p "$APP_DIR"
      sudo rm -rf "$DEST_APP"
      sudo mv "$APP_PATH" "$DEST_APP"
    fi

    APP_RESOURCES="${DEST_APP}/Contents/Resources"
    if [ ! -x "${APP_RESOURCES}/gloomberb" ]; then
      echo "Error: installed app is missing the gloom terminal command" >&2
      exit 1
    fi
    # Releases from before the command's rename ship it only as gloomberb.
    APP_CLI="${APP_RESOURCES}/gloom"
    if [ ! -x "$APP_CLI" ]; then
      APP_CLI="${APP_RESOURCES}/gloomberb"
    fi

    if owns_command "$DEST_CLI"; then
      install_symlink "$APP_CLI" "$DEST_CLI"
      install_symlink "${APP_RESOURCES}/gloomberb" "${INSTALL_DIR}/gloomberb"
      echo "Installed Gloom to ${DEST_APP}"
      echo "Installed terminal command to ${DEST_CLI} (gloomberb runs it too)"
    else
      install_symlink "${APP_RESOURCES}/gloomberb" "${INSTALL_DIR}/gloomberb"
      echo "Installed Gloom to ${DEST_APP}"
      skip_command "$DEST_CLI"
    fi
    remove_legacy_app
  }

  install_standalone_cli() {
    select_asset "gloom-${os}-${arch}${variant}.gz" || exit 1
    TMP="${TMP_DIR}/gloom"
    echo "Downloading ${ASSET} from ${DOWNLOAD_URL}"
    echo "Will install ${INSTALL_DIR}/gloom."
    if ! download_asset "$TMP"; then
      rm -f "$TMP"
      echo "Error: ${ASSET} is not available in the latest release." >&2
      if [ "$os" = "darwin" ] && [ "$arch" = "x64" ]; then
        echo "Intel Macs need a release that ships ${ASSET}." >&2
        echo "Run Gloom in the browser meanwhile: https://term.gloom.sh" >&2
        echo "Intel support: https://github.com/gloom-sh/gloomberb/issues/539" >&2
      fi
      if [ "$variant" = "-musl" ]; then
        echo "musl systems such as Alpine need a release that ships ${ASSET}." >&2
        echo "Install with Bun meanwhile: bun install -g @gloom-sh/terminal" >&2
      fi
      exit 1
    fi

    verify_download "$TMP"

    # Decompress
    echo "Extracting..."
    mv "$TMP" "$TMP.gz"
    gunzip "$TMP.gz"
    chmod +x "$TMP"
    if ! owns_command "$INSTALL_DIR/gloom"; then
      install_file "$TMP" "$INSTALL_DIR/gloomberb"
      skip_command "$INSTALL_DIR/gloom"
      return
    fi
    install_file "$TMP" "$INSTALL_DIR/gloom"
    # The command's previous name, kept for scripts and habits. This also
    # turns an install from before the rename into a link to the new binary.
    install_symlink "gloom" "$INSTALL_DIR/gloomberb"

    echo "Installed gloom to ${INSTALL_DIR}/gloom (gloomberb runs it too)"
  }

  RUN_COMMAND="gloom"

  if [ "$os" = "darwin" ] && [ "$arch" = "arm64" ]; then
    install_macos_app
  else
    if [ "$os" = "darwin" ]; then
      echo "Intel Mac detected. The desktop app is Apple Silicon only, so this installs"
      echo "the terminal app instead."
    fi
    install_standalone_cli
  fi

  # Every musl Bun binary links libstdc++, which minimal Alpine images lack.
  if [ "$variant" = "-musl" ]; then
    libstdcxx=""
    for lib in /lib/libstdc++.so.6 /usr/lib/libstdc++.so.6 /usr/local/lib/libstdc++.so.6; do
      if [ -e "$lib" ]; then libstdcxx="$lib"; fi
    done
    if [ -z "$libstdcxx" ]; then
      echo "Warning: gloom needs libstdc++. On Alpine: apk add libstdc++"
    fi
  fi

  # A folder this shell does not search (~/.local/bin on a new Mac) cannot run
  # the command by name: the first run goes by its path, so the line printed
  # works pasted into this same terminal, and the PATH line, appended to the
  # login shell's startup file, makes the name work in every new one.
  case ":$PATH:" in
    *":$INSTALL_DIR:"*)
      echo "Run '${RUN_COMMAND}' to start."
      ;;
    *)
      case "$INSTALL_DIR" in
        "$HOME"/*) path_dir="\$HOME/${INSTALL_DIR#"$HOME"/}" ;;
        *) path_dir="$INSTALL_DIR" ;;
      esac
      case "${SHELL##*/}" in
        zsh) path_hint="echo 'export PATH=\"${path_dir}:\$PATH\"' >> ~/.zshrc" ;;
        bash)
          if [ "$os" = "darwin" ]; then bash_profile="~/.bash_profile"; else bash_profile="~/.bashrc"; fi
          path_hint="echo 'export PATH=\"${path_dir}:\$PATH\"' >> ${bash_profile}"
          ;;
        fish) path_hint="fish_add_path ${INSTALL_DIR}" ;;
        *) path_hint="export PATH=\"${INSTALL_DIR}:\$PATH\"  (in your shell's startup file)" ;;
      esac
      echo "${INSTALL_DIR} is not on your PATH yet, so start Gloom with:"
      echo "  ${INSTALL_DIR}/${RUN_COMMAND}"
      echo "To run it as '${RUN_COMMAND}' in new terminals, add the folder to your PATH:"
      echo "  ${path_hint}"
      ;;
  esac
}

# Keep invocation last: a truncated download must not begin installing.
main "$@"
