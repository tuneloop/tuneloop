import json
from pathlib import Path

import pytest

from tuneloop_mining.sealed import ConfigKey, OpenError

VECTORS = json.loads((Path(__file__).parents[2] / "crates/core/data/sealed-vectors.json").read_text())


def test_the_control_planes_vectors_open():
    """The blobs the control plane's own sealer made, as the Rust side checks
    them (`the_typescript_vectors_open`): the same key, AAD and format."""
    key = ConfigKey.from_hex(VECTORS["key"])
    assert VECTORS["cases"]
    for case in VECTORS["cases"]:
        sealed = {"nonce": case["nonce"], "ciphertext": case["ciphertext"], "key_version": case["key_version"]}
        assert key.open(sealed, case["aad"]) == case["plaintext"], case["name"]


def test_a_blob_opens_only_for_its_own_organization():
    key = ConfigKey.from_hex(VECTORS["key"])
    case = VECTORS["cases"][0]
    sealed = {"nonce": case["nonce"], "ciphertext": case["ciphertext"]}
    with pytest.raises(OpenError):
        key.open(sealed, case["aad"] + "-other")


def test_a_key_that_is_not_32_bytes_of_hex_is_refused():
    with pytest.raises(ValueError):
        ConfigKey.from_hex("abcd")
