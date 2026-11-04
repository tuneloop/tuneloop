"""The host half of a Kubernetes snapshot: the capture's tar and its list of
gone paths become one gzipped layer with OCI whiteouts."""

import gzip
import hashlib
import io
import tarfile

from tuneloop_mining.sandbox.layer import build_layer, parse_listing, whiteouts


def capture_tar() -> bytes:
    """What GNU tar writes in the pod: changed paths, no recursion."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as t:

        def add(name, data=None, kind=tarfile.REGTYPE, link=""):
            info = tarfile.TarInfo(name)
            info.type, info.linkname, info.mtime = kind, link, 1_600_000_000
            if data is not None:
                info.size = len(data)
            t.addfile(info, io.BytesIO(data) if data is not None else None)

        add("etc/new.conf", b"new\n")
        add("srv/repo", kind=tarfile.DIRTYPE)
        add("srv/repo/a.py", b"print(1)\n")
        add("srv/repo/" + "deep/" * 30 + "long.txt", b"long name\n")
        # A directory replaced by a symlink: what was under it is hidden
        # by the symlink itself, and a whiteout under it would be invalid.
        add("opt/tool", kind=tarfile.SYMTYPE, link="/usr/local/tool")
    return buf.getvalue()


GONE = [
    "old.txt",
    "opt/tool/bin",
    "opt/tool/bin/t",
    "srv/repo/deleted.py",
    "var/cache",
    "var/cache c",  # sorts between var/cache and its children in C order
    "var/cache/x",
    "var/cache/x/y",
]


def test_whiteouts_name_only_the_topmost_gone_path():
    assert whiteouts(GONE, replaced={"opt/tool"}) == [
        ".wh.old.txt",
        "srv/repo/.wh.deleted.py",
        "var/.wh.cache",
        "var/.wh.cache c",
    ]


def test_listing_is_nul_separated():
    assert parse_listing(b"a\0b c\0d\ne\0") == ["a", "b c", "d\ne"]
    assert parse_listing(b"") == []


def test_layer_keeps_the_capture_and_appends_whiteouts(tmp_path):
    raw = capture_tar()
    (tmp_path / "capture.tar").write_bytes(raw)
    layer = build_layer(str(tmp_path / "capture.tar"), GONE, str(tmp_path / "layer.tar.gz"))

    blob = (tmp_path / "layer.tar.gz").read_bytes()
    assert layer.path == str(tmp_path / "layer.tar.gz")
    assert layer.size == len(blob)
    assert layer.digest == "sha256:" + hashlib.sha256(blob).hexdigest()
    tar = gzip.decompress(blob)
    assert layer.diff_id == "sha256:" + hashlib.sha256(tar).hexdigest()

    with tarfile.open(fileobj=io.BytesIO(tar)) as t:
        members = {m.name: m for m in t}
    assert list(members) == [
        "etc/new.conf",
        "srv/repo",
        "srv/repo/a.py",
        "srv/repo/" + "deep/" * 30 + "long.txt",
        "opt/tool",
        ".wh.old.txt",
        "srv/repo/.wh.deleted.py",
        "var/.wh.cache",
        "var/.wh.cache c",
    ]
    assert members["opt/tool"].issym() and members["opt/tool"].linkname == "/usr/local/tool"
    wh = members["var/.wh.cache"]
    assert wh.isfile() and wh.size == 0

    # The pod's own bytes go in untouched, ahead of the whiteouts: whatever
    # GNU tar recorded (owners, modes, long names) is what the layer has.
    end = raw.rstrip(b"\0")
    assert tar.startswith(end)


def test_layer_is_reproducible(tmp_path):
    (tmp_path / "c.tar").write_bytes(capture_tar())
    a = build_layer(str(tmp_path / "c.tar"), GONE, str(tmp_path / "a.gz"))
    b = build_layer(str(tmp_path / "c.tar"), GONE, str(tmp_path / "b.gz"))
    assert (a.digest, a.diff_id) == (b.digest, b.diff_id)


def test_nothing_changed_is_an_empty_layer(tmp_path):
    # GNU tar with an empty file list writes only the end-of-archive blocks.
    (tmp_path / "c.tar").write_bytes(b"\0" * 10240)
    layer = build_layer(str(tmp_path / "c.tar"), [], str(tmp_path / "l.gz"))
    with tarfile.open(fileobj=io.BytesIO(gzip.decompress((tmp_path / "l.gz").read_bytes()))) as t:
        assert t.getnames() == []
    assert layer.size > 0
