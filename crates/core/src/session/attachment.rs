//! An image or a file the developer sent, as the session keeps it: a marker
//! with its media type and the sha256 of its bytes, never the bytes. A replay
//! finds them by that hash in the request that carried the message, whatever
//! the wire or harness spelled them as.

use base64::Engine;

use super::model::ContentBlock;
use crate::blob::digest_of;

#[derive(Clone, Copy)]
pub enum Kind {
    Image,
    Document,
}

/// The marker for an attachment whose bytes the request holds (`bytes`), or
/// one it names only by reference (`None`: a URL, a file id).
pub fn marker(kind: Kind, media_type: Option<&str>, bytes: Option<&[u8]>) -> ContentBlock {
    let media_type = media_type.filter(|m| !m.is_empty()).map(str::to_string);
    let sha256 = bytes.map(|b| digest_of(b).as_str().to_string());
    match kind {
        Kind::Image => ContentBlock::Image { media_type, sha256 },
        Kind::Document => ContentBlock::Document { media_type, sha256 },
    }
}

/// The bytes of base64 text, or `None` for text that isn't.
pub fn base64(data: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::STANDARD.decode(data).ok()
}

/// A `data:` URL's media type and bytes: `data:image/png;base64,iVBOR…`.
/// `None` for any other URL, whose bytes the request doesn't hold.
pub fn data_url(url: &str) -> Option<(Option<&str>, Vec<u8>)> {
    let (head, data) = url.strip_prefix("data:")?.split_once(',')?;
    let media_type = head.strip_suffix(";base64")?;
    Some((
        (!media_type.is_empty()).then_some(media_type),
        base64(data)?,
    ))
}
