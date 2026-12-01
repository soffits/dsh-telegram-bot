#!/usr/bin/env bash
# Builds lumigram-pgp from Lumigram's OpenPGP crate at the commit in LUMIGRAM_COMMIT.
# Needs git and rustup (the toolchain in rust-toolchain.toml is installed on first use).
# Usage: ./build.sh [install-dir]   (the binary is target/release/lumigram-pgp; with a directory it is copied there)
set -euo pipefail
cd "$(dirname "$0")"
here=$(pwd)
commit=$(tr -d '[:space:]' < LUMIGRAM_COMMIT)
repo=${LUMIGRAM_REPO:-https://github.com/Lumysia/Lumigram.git}

# Only the crate's directory, at exactly that commit: no history, no Telegram sources, no submodules.
if [ "$(git -C core rev-parse HEAD 2>/dev/null || true)" != "$commit" ]; then
  rm -rf core
  git init -q core
  git -C core remote add origin "$repo"
  git -C core sparse-checkout set --no-cone /Lumigram/LumigramPGP/rust/
  git -C core fetch -q --depth 1 --filter=blob:none origin "$commit"
  git -C core -c advice.detachedHead=false checkout -q FETCH_HEAD
fi
test "$(git -C core rev-parse HEAD)" = "$commit"

# The same inputs give the same binary: pinned commit, lock file and toolchain, and no local paths in it.
export CARGO_INCREMENTAL=0
export RUSTFLAGS="--remap-path-prefix=$here=/lumigram-cli --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
cargo build --release --locked
"$here/target/release/lumigram-pgp" --version

if [ $# -gt 0 ]; then
  install -D -m 0755 target/release/lumigram-pgp "$1/lumigram-pgp"
  echo "installed $1/lumigram-pgp"
fi
