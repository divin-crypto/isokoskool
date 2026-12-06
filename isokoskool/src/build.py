#!/usr/bin/env python3
"""Assemble the single-file app.

Inlines src/styles.css and the JavaScript modules in src/js/ (wrapped in
one function, in dependency order) into src/index.template.html and writes
the result to ./index.html.

The page loads the Supabase SDK from the jsDelivr CDN with one <script>
tag (see the template), so the output stays a single small HTML file.

Usage: python3 src/build.py
"""
import base64
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "src")
JS_DIR = os.path.join(SRC, "js")
OUT = os.path.join(ROOT, "index.html")

# Concatenation order matters: later modules use declarations from earlier ones.
JS_ORDER = [
    "cloud.js",        # Firebase Auth, Firestore listeners, Storage uploads
    "files.js",        # file/folder pickers, folder ZIP, download helper
    "core.js",         # state, helpers, marketplace, stories, profiles, admin
    "media.js",        # photos and videos loaded from the cloud
    "editor.js",       # video editor: trim, turn, speed, colour, auto edit
    "inbox.js",        # chat, file cards, typing and seen notices
    "shorts.js",       # vertical short-video feed
    "share.js",        # peer-to-peer game transfer (WebRTC, no storage)
    "games.js",        # game library with paid/free downloads
    "boot.js",         # global listeners and start-up
]

PLACEHOLDERS = ("/*__STYLES__*/", "/*__APP_JS__*/")


def read(path: str) -> str:
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def app_js() -> str:
    parts = []
    for name in JS_ORDER:
        path = os.path.join(JS_DIR, name)
        if not os.path.exists(path):
            sys.exit(f"ERROR: missing JavaScript module {os.path.relpath(path, ROOT)}")
        parts.append(read(path).strip())
    js = "(function () {\n'use strict';\n\n" + "\n\n".join(parts) + "\n\n})();"

    # Fail the build on a syntax error instead of shipping a broken page.
    node = shutil.which("node")
    if node:
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tmp:
            tmp.write(js)
        try:
            result = subprocess.run([node, "--check", tmp.name], capture_output=True, text=True)
            if result.returncode != 0:
                sys.exit("ERROR: JavaScript syntax check failed:\n" + result.stderr)
        finally:
            os.unlink(tmp.name)
    return js


def main() -> None:
    template = read(os.path.join(SRC, "index.template.html"))
    css = read(os.path.join(SRC, "styles.css")).strip()
    js = app_js()

    # The typeface travels inside the page: a hosted or offline copy looks the
    # same, and no request goes to a font CDN (it would fail in a sandboxed
    # preview and be blocked on some school networks).
    font_path = os.path.join(SRC, "assets", "inter-latin.woff2")
    if not os.path.exists(font_path):
        sys.exit("ERROR: missing src/assets/inter-latin.woff2")
    with open(font_path, "rb") as fh:
        font_b64 = base64.b64encode(fh.read()).decode("ascii")
    if css.count("__FONT_INTER__") != 1:
        sys.exit("ERROR: styles.css must contain exactly one __FONT_INTER__ placeholder")
    css = css.replace("__FONT_INTER__", font_b64)

    for label, content in (("styles.css", css), ("app js", js)):
        if "</script" in content.lower():
            sys.exit(f"ERROR: {label} contains a closing script tag and cannot be inlined safely.")

    html = template
    for placeholder in PLACEHOLDERS:
        if html.count(placeholder) != 1:
            sys.exit(f"ERROR: expected exactly one {placeholder} in the template.")
    html = html.replace("/*__STYLES__*/", css)
    html = html.replace("/*__APP_JS__*/", js)

    with open(OUT, "w", encoding="utf-8") as fh:
        fh.write(html)

    kb = os.path.getsize(OUT) / 1024
    print(f"wrote {os.path.relpath(OUT, ROOT)}  ({kb:.0f} KB, {html.count(chr(10)) + 1} lines)")


if __name__ == "__main__":
    main()
