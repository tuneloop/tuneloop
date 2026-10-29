"""Opening what the control plane sealed: an organization's Modal token.

The format is `crates/core/src/sealed.rs`'s: AES-256-GCM under the
deployment's `TUNELOOP_CONFIG_KEY` (64 hex characters), the organization id as
the AAD, and `{nonce, ciphertext, key_version}` with `ciphertext` the hex of
the ciphertext followed by its 16-byte tag. `crates/core/data/sealed-vectors.json`
pins it for all three languages.
"""

from __future__ import annotations

import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class OpenError(Exception):
    """The blob would not open: the wrong key, the wrong organization, or
    tampering. GCM can't tell these apart, so neither does this."""


class ConfigKey:
    def __init__(self, key: bytes):
        self._key = key

    @classmethod
    def from_hex(cls, text: str) -> ConfigKey:
        key = bytes.fromhex(text.strip())
        if len(key) != 32:
            raise ValueError(f"a config key is 32 bytes; this is {len(key)}")
        return cls(key)

    @classmethod
    def from_env(cls) -> ConfigKey:
        return cls.from_hex(os.environ["TUNELOOP_CONFIG_KEY"])

    def open(self, sealed: dict, aad: str) -> str:
        try:
            nonce = bytes.fromhex(sealed["nonce"])
            body = bytes.fromhex(sealed["ciphertext"])
            # `cryptography` takes the tag appended, as Rust's `aes-gcm` does.
            return AESGCM(self._key).decrypt(nonce, body, aad.encode()).decode()
        except (KeyError, ValueError, InvalidTag) as e:
            raise OpenError(f"a sealed value would not open ({type(e).__name__})") from None
