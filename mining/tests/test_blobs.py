import hashlib

import zstandard

from tuneloop_mining.blobs import LocalBlobs, s3_key


def test_a_blob_is_kept_by_its_digest_in_the_gateways_layout(tmp_path):
    blobs = LocalBlobs(tmp_path)
    ref = blobs.put(b"diff --git a/x b/x\n")
    assert ref == hashlib.sha256(b"diff --git a/x b/x\n").hexdigest()
    assert (tmp_path / ref[:2] / f"{ref[2:]}.zst").is_file()
    assert blobs.get(ref) == b"diff --git a/x b/x\n"
    assert blobs.put(b"diff --git a/x b/x\n") == ref, "the same bytes, the same blob"


def test_a_blob_the_gateway_wrote_reads_back(tmp_path):
    """Rust's zstd frames don't record their size, which a one-shot
    decompress refuses."""
    body = b"x" * 5000
    ref = hashlib.sha256(body).hexdigest()
    (tmp_path / ref[:2]).mkdir()
    frame = zstandard.ZstdCompressor(write_content_size=False).compress(body)
    (tmp_path / ref[:2] / f"{ref[2:]}.zst").write_bytes(frame)
    assert LocalBlobs(tmp_path).get(ref) == body


def test_an_s3_key_has_the_gateways_prefix_and_fan_out():
    assert s3_key("blobs", "abcdef") == "blobs/ab/cdef.zst"
