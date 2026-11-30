#!/usr/bin/env python3
"""Serves the fixtures the engine end-to-end tests download.

Run it, then `tools/run-e2e.sh` (which starts it for you):

    python3 tools/e2e_server.py --port 8123 --dir /tmp/nshdl-e2e
"""

import argparse
import functools
import http.server
import os
import pathlib
import secrets
import socketserver
import subprocess
import sys

SEGMENTS = 3

# The AES-128 stream whose key only answers to this page: it proves the key
# request carries the download's Referer. Hits are counted to prove the key is
# fetched once per download, not once per segment.
REFERER = "https://site.test/watch/1"
KEY_LOG = "hls/enc-ref/key-hits.log"


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 (an http.server hook)
        if self.path == "/hls/redirect.m3u8":
            # A playlist that lives elsewhere: its segments are relative to the
            # address that answered, not to this short link.
            self.send_response(302)
            self.send_header("Location", "/hls/v0/index.m3u8")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if self.path.startswith("/hls/enc-ref/"):
            name = self.path.rsplit("/", 1)[-1]
            if name == "key.bin":
                # One line per request, so a test can count them without network.
                with open(pathlib.Path(self.directory) / KEY_LOG, "a", encoding="utf-8") as log:
                    log.write("key\n")
                if self.headers.get("Referer") != REFERER:
                    self.send_error(403)
                    return
        super().do_GET()


def encrypted(data: bytes, key: bytes, iv: bytes) -> bytes:
    return subprocess.run(
        ["openssl", "enc", "-aes-128-cbc", "-K", key.hex(), "-iv", iv.hex()],
        input=data,
        capture_output=True,
        check=True,
    ).stdout


def build(root: pathlib.Path) -> None:
    """Writes the files once: two plain files, a clear HLS stream, an AES-128 one."""
    if (root / "big.bin").exists() and (root / "hls" / "enc-ref" / "ref.m3u8").exists():
        return
    root.mkdir(parents=True, exist_ok=True)
    (root / "small.bin").write_bytes(secrets.token_bytes(1024 * 1024))
    (root / "proxy-target.bin").write_bytes(secrets.token_bytes(256 * 1024))
    (root / "big.bin").write_bytes(secrets.token_bytes(12 * 1024 * 1024))

    segments = [secrets.token_bytes(100 * 1024) for _ in range(SEGMENTS)]
    clear = root / "hls" / "v0"
    clear.mkdir(parents=True, exist_ok=True)
    for index, data in enumerate(segments):
        (clear / f"seg{index}.ts").write_bytes(data)
    (clear / "index.m3u8").write_text(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n"
        + "".join(f"#EXTINF:4.0,\nseg{index}.ts\n" for index in range(SEGMENTS))
        + "#EXT-X-ENDLIST\n"
    )
    (root / "hls" / "master.m3u8").write_text(
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nv0/index.m3u8\n"
    )

    key = secrets.token_bytes(16)
    iv = bytes(range(16))
    write_encrypted(root / "hls" / "enc", segments, key, iv)


def write_encrypted(target: pathlib.Path, segments: list[bytes], key: bytes, iv: bytes, name: str = "index.m3u8") -> None:
    try:
        target.mkdir(parents=True, exist_ok=True)
        (target / "key.bin").write_bytes(key)
        lines = [
            "#EXTM3U",
            "#EXT-X-VERSION:3",
            "#EXT-X-TARGETDURATION:4",
            "#EXT-X-MEDIA-SEQUENCE:0",
            '#EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x' + iv.hex(),
        ]
        for index, data in enumerate(segments):
            (target / f"seg{index}.ts").write_bytes(encrypted(data, key, iv))
            lines += ["#EXTINF:4.0,", f"seg{index}.ts"]
        lines.append("#EXT-X-ENDLIST")
        (target / name).write_text("\n".join(lines) + "\n")
    except OSError as error:
        # A host without openssl still serves the clear stream and the rest;
        # the AES test is the only one that needs this fixture.
        print(f"skip the AES-128 fixture: {error}", file=sys.stderr)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8123)
    parser.add_argument("--dir", default="/tmp/nshdl-e2e")
    args = parser.parse_args()
    root = pathlib.Path(args.dir)
    build(root)
    write_encrypted(root / "hls" / "enc-ref", [secrets.token_bytes(100 * 1024) for _ in range(SEGMENTS)],
                    secrets.token_bytes(16), bytes(range(16)), name="ref.m3u8")
    handler = functools.partial(Handler, directory=str(root))
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(("127.0.0.1", args.port), handler) as server:
        print(f"serving {root} at http://127.0.0.1:{args.port}/", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
