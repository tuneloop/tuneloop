"""Which of a diff's changes are tests (`replay/files_check.py`), and the verifier script's split of a candidate's
patch into test and source files, which must read paths the same way."""

from __future__ import annotations

import re
import subprocess
import unittest

from tuneloop_mining.replay import files_check, verifier

# each runner's own default discovery (go test, Jest's testMatch, pytest's python_files, RSpec's pattern), and the
# layouts the pattern already read
TEST_PATHS = [
    "pkg/foo_test.go",
    "src/__tests__/a.js",
    "test_x.py",
    "pkg/test_x.py",
    "x_test.py",
    "spec/models/a_spec.rb",
    "tests/it.rs",
    "src/foo.test.ts",
    "src/test/java/A.java",
    "crates/core/src/foo/tests.rs",
]
SOURCE_PATHS = [
    "crates/core/src/translate.rs",
    "src/latest.go",
    "pkg/attest_x.py",
    "src/foo_test_utils.py",
    "lib/greatest.rb",
]

RUST_NEW_TEST = """diff --git a/crates/core/src/translate.rs b/crates/core/src/translate.rs
index 6c298d0..dc0e64a 100644
--- a/crates/core/src/translate.rs
+++ b/crates/core/src/translate.rs
@@ -887,6 +889,9 @@ fn effort_from_openai(request: &Map<String, Value>) -> Option<Effort> {
     None
 }
\x20
+fn json_schema_format(body: &Value) -> Option<&Value> {
+    body.pointer("/text/format")
+}
@@ -5118,6 +5124,12 @@ mod tests {
     }
\x20
+    #[test]
+    fn structured_output_is_carried() {
+        assert!(json_schema_format(&json!({})).is_none());
+    }
+
     fn sample() -> Value {
"""

# a test edited in place: no attribute added, but git's header puts the hunk in `mod tests`
RUST_EDITED_TEST = """diff --git a/crates/core/src/translate.rs b/crates/core/src/translate.rs
index 6c298d0..dc0e64a 100644
--- a/crates/core/src/translate.rs
+++ b/crates/core/src/translate.rs
@@ -3113,7 +3113,7 @@ mod tests {
         let got = translate(&body);
-        assert_eq!(got["effort"], "low");
+        assert_eq!(got["effort"], "medium");
     }
"""

RUST_SOURCE_ONLY = """diff --git a/crates/core/src/translate.rs b/crates/core/src/translate.rs
index 6c298d0..dc0e64a 100644
--- a/crates/core/src/translate.rs
+++ b/crates/core/src/translate.rs
@@ -6448,6 +6448,9 @@ pub fn anthropic_to_responses(
     let mut out = Map::new();
+    if let Some(f) = json_schema_format(&body) {
+        out.insert("text".into(), json!({"format": f}));
+    }
     out
"""

# a doc that shows a Rust test is not one
DOC_WITH_A_TEST_ATTRIBUTE = """diff --git a/docs/adding-a-model.md b/docs/adding-a-model.md
index 1111111..2222222 100644
--- a/docs/adding-a-model.md
+++ b/docs/adding-a-model.md
@@ -54,6 +54,9 @@ for a drop.
+```rust
+#[test]
+fn my_model_is_listed() {}
+```
"""


def _file(path: str) -> str:
    return f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n-a\n+b\n"


class TestPaths(unittest.TestCase):
    def test_each_runners_default_test_files_are_tests(self):
        self.assertEqual([p for p in TEST_PATHS if not files_check.has_tests(_file(p))], [])
        self.assertEqual([p for p in SOURCE_PATHS if files_check.has_tests(_file(p))], [])

    def test_the_verifier_splits_a_patch_by_the_same_paths(self):
        """The script's own `grep -Ei` / `grep -Eiv` lines, run by grep on the paths of a patch."""
        greps = re.findall(r"grep -Ei(v?) '([^']+)'", verifier.VERIFIER_SH)
        self.assertEqual(sorted(v for v, _ in greps), ["", "v"])
        paths = "".join(p + "\n" for p in TEST_PATHS + SOURCE_PATHS)
        for v, pattern in greps:
            got = subprocess.run(
                ["grep", f"-Ei{v}", pattern], input=paths, capture_output=True, text=True, check=False
            ).stdout.splitlines()
            self.assertEqual(got, SOURCE_PATHS if v else TEST_PATHS)


class RustInlineTests(unittest.TestCase):
    """Rust's unit tests sit in the source file (`#[cfg(test)] mod tests`): no path names them."""

    def test_a_test_added_or_edited_in_a_source_file_is_a_test(self):
        for diff in (RUST_NEW_TEST, RUST_EDITED_TEST):
            self.assertTrue(files_check.has_inline_tests(diff))
            self.assertTrue(files_check.has_tests(diff))

    def test_source_changes_alone_are_not(self):
        for diff in (RUST_SOURCE_ONLY, DOC_WITH_A_TEST_ATTRIBUTE):
            self.assertFalse(files_check.has_inline_tests(diff))
            self.assertFalse(files_check.has_tests(diff))

    def test_tests_in_a_test_file_are_not_inline(self):
        diff = RUST_NEW_TEST.replace("crates/core/src/translate.rs", "crates/core/tests/translate.rs")
        self.assertFalse(files_check.has_inline_tests(diff))
        self.assertTrue(files_check.has_tests(diff))

    def test_a_file_split_still_counts_the_file_as_source(self):
        r = files_check.compare(RUST_NEW_TEST, RUST_NEW_TEST)
        self.assertEqual((r["required_src"], r["required_test"]), (1, 0))


if __name__ == "__main__":
    unittest.main()
