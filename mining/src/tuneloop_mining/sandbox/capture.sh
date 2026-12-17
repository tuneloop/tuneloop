# What changed on a sandbox's root filesystem since it started, for a
# Kubernetes snapshot (docs/internal/session-analytics.md, E5). It runs in the pod,
# passed inline: bash -c "<this>" capture SCRATCH MODE
#
#   baseline  at start: SCRATCH/marker, then SCRATCH/baseline, every path
#             there is
#   diff      at a snapshot: SCRATCH/layer.tar, every file, directory or
#             symlink whose ctime is newer than the marker (the entries
#             themselves, not what is under them), and SCRATCH/gone, the
#             baseline paths that are no longer there
#
# Paths are relative to / and NUL-separated, so any name survives. The host
# turns gone paths into whiteouts and the tar into a layer (layer.py).
# ctime, not mtime: tar and `cp -p` restore old mtimes, but only the kernel
# sets a ctime.
#
# Left out: the kernel's filesystems, /run, /tmp, the scratch dir, and the
# files the kubelet mounts over the image's; -xdev keeps out other mounts.
# A listing that fails stops the capture: a path missing from it would read
# as deleted, and its whiteout would delete it from the snapshot.
#
# Needs bash, GNU findutils, coreutils and tar, as Debian-based images have.
set -euo pipefail
export LC_ALL=C
scratch=$1
cd /

paths() {
    find . -mindepth 1 -xdev \( -path ./proc -o -path ./sys -o -path ./dev -o -path ./run \
        -o -path ./tmp -o -path ".$scratch" -o -path ./etc/hosts -o -path ./etc/hostname \
        -o -path ./etc/resolv.conf \) -prune -o "$@" -printf '%P\0'
}

case $2 in
baseline)
    mkdir -p "$scratch"
    # The marker first, so a path made while listing is newer than it and
    # taken, not missed by both.
    touch "$scratch/marker"
    paths -true | sort -z > "$scratch/baseline"
    ;;
diff)
    paths -true | sort -z > "$scratch/now"
    comm -z -23 "$scratch/baseline" "$scratch/now" > "$scratch/gone"
    paths -cnewer "$scratch/marker" \( -type f -o -type d -o -type l \) > "$scratch/changed"
    # Exit 1 is "file changed as we read it", from something still running.
    tar -c -f "$scratch/layer.tar" --null --no-recursion --numeric-owner -T "$scratch/changed" \
        || [ $? -eq 1 ]
    ;;
*)
    echo "usage: capture SCRATCH baseline|diff" >&2
    exit 2
    ;;
esac
