"""Verify ZIP payloads on any build machine. Run native desktop smoke on matching systems."""
import argparse
import hashlib
import json
import os
import platform
import re
import struct
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]


def check_architecture(z, entry, mac, arch):
    with z.open(entry) as binary:
        header = binary.read(4096)
    if mac:
        assert header[:4] == b"\xcf\xfa\xed\xfe", entry
        cpu = struct.unpack_from("<I", header, 4)[0]
        assert cpu == {"arm64": 0x100000c, "x64": 0x1000007}[arch], entry
    else:
        assert header[:2] == b"MZ", entry
        loc = struct.unpack_from("<I", header, 60)[0]
        assert header[loc:loc+4] == b"PE\0\0", entry
        assert struct.unpack_from("<H", header, loc+4)[0] == {"arm64": 0xaa64, "x64": 0x8664}[arch], entry


def verify(archive, static=False):
    match = re.fullmatch("BiliSongBox-v" + re.escape(VERSION) + r"-desktop-(macos|windows)-(x64|arm64)\.zip", archive.name)
    if not match:
        raise ValueError("Unexpected archive version or target")
    system, arch = match.groups()
    mac = system == "macos"
    exe = "BiliSongBox.app/Contents/MacOS/BiliSongBox" if mac else "BiliSongBox/BiliSongBox.exe"
    resources = "BiliSongBox.app/Contents/Resources/" if mac else "BiliSongBox/resources/"
    service = resources + "songbox/"
    # macOS ditto stores UTF-8 names without ZIP's language encoding bit.
    with zipfile.ZipFile(archive, metadata_encoding="utf-8") as z:
        assert z.testzip() is None, "ZIP CRC failed"
        names = set(z.namelist())
        assert all(not n.startswith(("/", service + "data/", service + "services/", service + "node_modules/electron/"))
                   and ".." not in n.split("/") and not n.endswith(("/.env", ".sqlite", ".sqlite-shm",
                   ".sqlite-wal", ".7z", ".key", ".pem")) for n in names)
        check_architecture(z, exe, mac, arch)
        check_architecture(z, service + ("runtime/node" if mac else "runtime/node.exe"), mac, arch)
        for folder in (service, resources + "app/"):
            assert json.loads(z.read(folder + "package.json"))["version"] == VERSION
        for d in ("src", "web", "browser-extension"):
            for p in (ROOT/d).rglob("*"):
                if p.is_file() and not p.name.startswith("."):
                    entry = service + p.relative_to(ROOT).as_posix()
                    assert z.read(entry) == p.read_bytes(), entry
        for p in (ROOT / "desktop").glob("*.cjs"):
            assert z.read(resources + "app/desktop/" + p.name) == p.read_bytes(), p.name
        assert {n[len(service):] for n in names if n.startswith(service+"media/") and not n.endswith("/")} == {
            "media/星轨 - SongBox.wav", "media/雨后 - SongBox.wav"}
        for sample in ("星轨", "雨后"):
            asset = "media/" + sample + " - SongBox.wav"
            assert z.read(service + asset) == (ROOT / asset).read_bytes()
        assert service+"node_modules/music-metadata/package.json" in names
        assert service+"node_modules/opencc-js/dist/esm/t2cn.js" in names
        assert service+"node_modules/@music163/ncm-cli/dist/index.js" in names
        if mac:
            assert z.read(resources + "electron.icns") == (ROOT/"desktop/icon.icns").read_bytes()
        else:
            assert max(map(len, names)) < 180
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    print("Checked ZIP, version, desktop and Node CPU, service files, icons and privacy", archive.name, digest, flush=True)
    if static:
        return
    if platform.system() != ("Darwin" if mac else "Windows"):
        raise RuntimeError("Native smoke needs matching OS. Use --static for archive checks only.")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "点歌台 解压测试"
        root.mkdir()
        if mac:
            subprocess.run(["ditto","-x","-k",archive,root],check=True)
            subprocess.run(["codesign","--verify","--deep","--strict",root/"BiliSongBox.app"],check=True)
        else:
            subprocess.run(["powershell.exe","-NoProfile","-NonInteractive","-Command",
                            "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath $env:BSB_ARCHIVE -DestinationPath $env:BSB_DEST"],
                           env={**os.environ,"BSB_ARCHIVE":str(archive),"BSB_DEST":str(root)},check=True)
        report = root / "smoke.json"
        cache = Path(tmp) / "cache"
        cache.mkdir()
        env = {**os.environ, "TMPDIR":str(cache), "TEMP":str(cache), "TMP":str(cache),
               "BILISONGBOX_SMOKE_REPORT":str(report)}
        env.pop("ELECTRON_RUN_AS_NODE", None)
        env["PATH"] = "/usr/bin:/bin" if mac else os.path.join(os.environ["SystemRoot"],"System32")
        subprocess.run([root/exe,"--smoke-test"],cwd=root,env=env,check=True,timeout=100)
        result = json.loads(report.read_text(encoding="utf-8"))
        assert result["version"] == VERSION and result["port"] > 0
        assert all(result[key] is True for key in ("ok","backgroundPlayback","tray","roomFixture","neteaseFixture",
                                                  "giftControls","randomControls","guide"))
        print("Passed desktop smoke", archive.name, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--static",action="store_true",help="Check archives without running the app")
    parser.add_argument("archives",nargs="+",type=Path)
    args = parser.parse_args()
    for file in args.archives:
        verify(file.resolve(),args.static)
