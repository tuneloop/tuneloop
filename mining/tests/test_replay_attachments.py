"""What a replay does with the images and files a developer sent: each is a file in the sandbox, and the message
names where it is."""

from tuneloop_mining.replay import attachments
from tuneloop_mining.sandbox.base import Recorded

PNG = {"type": "image", "media_type": "image/png", "blob": "a" * 64}
JPEG = {"type": "image", "media_type": "image/jpeg", "blob": "b" * 64}
PDF = {"type": "document", "media_type": "application/pdf", "blob": "c" * 64}
GONE = {"type": "image", "media_type": None, "blob": None}  # sent by reference: no request holds its bytes


def test_each_attachment_has_its_own_file_named_for_its_bytes():
    assert attachments.path(PNG) == f"{attachments.DIR}/{'a' * 16}.png"
    assert attachments.path(PDF).endswith(".pdf")
    assert attachments.path({**PNG, "media_type": "image/x-unknown"}) == f"{attachments.DIR}/{'a' * 16}"
    assert attachments.path(GONE) is None


def test_each_image_mark_in_the_typed_text_is_pointed_at_its_file():
    text = "compare [Image #1] with [Image #2]; the first, [Image #1], is right"
    assert attachments.point(text, [PNG, JPEG]) == (
        f"compare [Image #1: {attachments.path(PNG)}] with [Image #2: {attachments.path(JPEG)}]; "
        f"the first, [Image #1: {attachments.path(PNG)}], is right"
    )


def test_marks_are_matched_by_order_whatever_their_numbers():
    """Claude Code numbers images across the session: a later message's first can be #3."""
    assert attachments.point("and now [Image #3]", [JPEG]) == f"and now [Image #3: {attachments.path(JPEG)}]"


def test_an_attachment_no_mark_names_gets_a_line_of_its_own():
    assert attachments.point("see the spec", [PDF]) == f"see the spec\n\n[File: {attachments.path(PDF)}]"
    assert attachments.point("", [JPEG]) == f"[Image: {attachments.path(JPEG)}]", "an image-only message"
    assert attachments.point("[Image #1] and this", [PNG, JPEG]) == (
        f"[Image #1: {attachments.path(PNG)}] and this\n\n[Image: {attachments.path(JPEG)}]"
    )


def test_one_whose_bytes_no_request_held_says_so():
    assert attachments.point("what's this? [Image #1]", [GONE]) == "what's this? [Image #1: not available]"
    assert attachments.point("", [GONE]) == "[Image: not available]"


def test_a_message_with_no_attachments_is_as_written():
    assert attachments.point("fix [Image #1]", []) == "fix [Image #1]"


def test_putting_them_writes_each_held_one_where_its_path_says():
    sb = Recorded()
    blobs = {PNG["blob"]: b"png bytes", PDF["blob"]: b"pdf bytes"}
    attachments.put(sb, blobs.get, [PNG, GONE, PDF])
    assert sb.files == {attachments.path(PNG): b"png bytes", attachments.path(PDF): b"pdf bytes"}


def test_what_a_harness_writes_beside_an_image_about_the_developers_copy_goes():
    """Claude Code's `[Image: source: <path>]` and Codex's `<image name=[Image #1] path="<path>">` … `</image>`
    name a file the sandbox lacks; the message names the sandbox's own instead. As each sent it (11-11)."""
    claude = "Text + image dropped in:\n\n[Image #1]\n[Image: source: /Users/b/Desktop/Screenshot 4.29.05 PM.png]"
    assert attachments.point(claude, [PNG]) == f"Text + image dropped in:\n\n[Image #1: {attachments.path(PNG)}]"
    codex = '<image name=[Image #1] path="/Users/b/Desktop/Screenshot.png">\n</image>\nText + image dropped in:\n\n[Image #1]'
    assert attachments.point(codex, [PNG]) == f"Text + image dropped in:\n\n[Image #1: {attachments.path(PNG)}]"
    assert attachments.point('<image name=[Image #1] path="/a.png">\n</image>\n[Image #1]', [PNG]) == (
        f"[Image #1: {attachments.path(PNG)}]"
    ), "an image-only message"
    assert attachments.point(claude, []) == claude, "nothing is taken from a message with no attachment"


def test_opencodes_marks_have_no_hash():
    """opencode marks them `[Image 1] [Image 2] `, numbered per message (11-11)."""
    assert attachments.point("Image + Text:\n\n[Image 1] [Image 2] ", [PNG, JPEG]) == (
        f"Image + Text:\n\n[Image 1: {attachments.path(PNG)}] [Image 2: {attachments.path(JPEG)}] "
    )
