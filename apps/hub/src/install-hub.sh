#!/usr/bin/env bash
set -euo pipefail

install_hub() (
  release_url=$1
  version=$2
  app_origin=${3:-}
  bin_dir="$HOME/.local/bin"

  case "$(uname -s)" in
    Darwin) platform=darwin ;;
    Linux) platform=linux ;;
    *) printf 'Use the manual Hub CLI download for this operating system.\n' >&2; exit 1 ;;
  esac
  machine=$(uname -m)
  if [[ "$platform" == darwin && $(sysctl -n hw.optional.arm64 2>/dev/null || true) == 1 ]]; then
    machine=arm64
  fi
  case "$machine" in
    x86_64|amd64) arch=amd64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) printf 'Hub CLI has no binary for %s.\n' "$machine" >&2; exit 1 ;;
  esac

  if command -v sha256sum >/dev/null 2>&1; then
    checksum=(sha256sum --check)
  elif command -v shasum >/dev/null 2>&1; then
    checksum=(shasum -a 256 --check)
  else
    printf 'Install sha256sum or shasum to verify the Hub CLI download.\n' >&2
    exit 1
  fi

  asset="nudocs-hub-$platform-$arch"
  if ! expected=$(hub_checksum "$asset" 2>/dev/null); then
    asset="hub-$platform-$arch"
    expected=$(hub_checksum "$asset")
  fi
  mkdir -p "$bin_dir"
  stage=$(mktemp -d "$bin_dir/.hub-install.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT

  curl -q --fail --silent --show-error --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 120 \
    --output "$stage/$asset" "$release_url/$asset"
  (
    cd "$stage"
    printf '%s  %s\n' "$expected" "$asset" | "${checksum[@]}" -
  ) || { printf 'Could not verify the Hub CLI checksum.\n' >&2; exit 1; }
  if [[ -d "$bin_dir/nudocs-hub" ]]; then
    printf '%s is a directory. Choose another location for it before installing Hub CLI.\n' "$bin_dir/nudocs-hub" >&2
    exit 1
  fi
  alias_owned_by_hub() {
    local target_path=$1
    if [[ ! -e "$target_path" && ! -L "$target_path" ]]; then
      return 0
    fi
    if [[ "${NUDOCS_HUB_REPLACE_ALIASES:-0}" == "1" ]]; then
      return 0
    fi
    if [[ -L "$target_path" ]]; then
      local link_target
      link_target=$(readlink "$target_path" 2>/dev/null || true)
      case "$link_target" in
        "$bin_dir/nudocs-hub"|nudocs-hub|./nudocs-hub)
          return 0
          ;;
      esac
    fi
    return 1
  }
  install_nhub=0
  install_hub_alias=0
  for alias_name in nhub hub; do
    if alias_owned_by_hub "$bin_dir/$alias_name"; then
      if [[ -d "$bin_dir/$alias_name" && ! -L "$bin_dir/$alias_name" ]]; then
        printf '%s is a directory. Choose another location for it before installing Hub CLI.\n' "$bin_dir/$alias_name" >&2
        exit 1
      fi
      if [[ "$alias_name" == "nhub" ]]; then
        install_nhub=1
      else
        install_hub_alias=1
      fi
    fi
  done
  replace_alias_link() {
    local src_link=$1
    local dst_path=$2
    if [[ "$platform" == darwin ]]; then
      mv -fh "$src_link" "$dst_path"
    elif mv -fT "$src_link" "$dst_path" 2>/dev/null; then
      :
    else
      # Non-GNU Linux (e.g. BusyBox) fallback: unlink an existing symlink first so mv never enters a target directory.
      if [[ -L "$dst_path" ]]; then
        rm -f "$dst_path"
      fi
      mv -f "$src_link" "$dst_path"
    fi
  }
  chmod 755 "$stage/$asset"
  mv -f "$stage/$asset" "$bin_dir/nudocs-hub"
  installed_aliases=()
  preserved_aliases=()
  if [[ "$install_nhub" == "1" ]]; then
    ln -s "$bin_dir/nudocs-hub" "$stage/nhub"
    replace_alias_link "$stage/nhub" "$bin_dir/nhub"
    installed_aliases+=(nhub)
  else
    preserved_aliases+=(nhub)
  fi
  if [[ "$install_hub_alias" == "1" ]]; then
    ln -s "$bin_dir/nudocs-hub" "$stage/hub"
    replace_alias_link "$stage/hub" "$bin_dir/hub"
    installed_aliases+=(hub)
  else
    preserved_aliases+=(hub)
  fi
  if [[ ${#installed_aliases[@]} -gt 0 ]]; then
    printf 'Installed nudocs-hub %s (with aliases: %s) to %s\n' "$version" "${installed_aliases[*]}" "$bin_dir"
  else
    printf 'Installed nudocs-hub %s to %s\n' "$version" "$bin_dir"
  fi
  if [[ ${#preserved_aliases[@]} -gt 0 ]]; then
    for kept in "${preserved_aliases[@]}"; do
      printf 'Preserved existing %s/%s (not owned by nudocs-hub); run %s/nudocs-hub (or nudocs-hub) directly, or set NUDOCS_HUB_REPLACE_ALIASES=1 to replace %s.\n' "$bin_dir" "$kept" "$bin_dir" "$kept" >&2
    done
  fi

  if [[ -n "$app_origin" ]]; then
    guide_msg="Check $app_origin/api/public/setup.md (or $app_origin/getting-started) for current sign-in instructions."
  else
    guide_msg="Check your Hub's /getting-started page for current sign-in instructions."
  fi

  case ":${PATH:-}:" in
    *":$bin_dir:"*|*":$bin_dir/:"*) printf '%s\n' "$guide_msg"; exit 0 ;;
  esac

  user_shell=${SHELL:-}
  case "${user_shell##*/}" in
    zsh) rc="$HOME/.zshrc" ;;
    bash) rc="$HOME/.bashrc" ;;
    *)
      printf 'Add %s to your shell PATH. %s\n' "$bin_dir" "$guide_msg"
      exit 0
      ;;
  esac
  path_line='export PATH="$HOME/.local/bin:$PATH"'
  if ! grep -Fxq -- "$path_line" "$rc" 2>/dev/null; then
    if ! printf '\n%s\n' "$path_line" >> "$rc"; then
      printf 'Add %s to your PATH manually. %s\n' "$bin_dir" "$guide_msg"
      exit 0
    fi
    printf 'Added %s to PATH in %s\n' "$bin_dir" "$rc"
  fi
  printf 'Refresh PATH with:\n  source %q\n%s\n' "$rc" "$guide_msg"
)

# The Hub appends the checksum lookup and invocation after this function so an incomplete download cannot install.
