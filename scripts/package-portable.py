"""Build the portable app or the production resources used by the desktop app."""
import argparse
import hashlib
import json
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
NODE = "24.24.0"
# https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
RUNTIMES = {
    "win-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
    "win-arm64": "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
    "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
    "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
}


def copy_runtime(stage, tmp, target, runtime_dir=None):
    base = f"node-v{NODE}-{target}"
    windows = target.startswith("win-")
    filename = base + (".zip" if windows else ".tar.gz")
    archive = (runtime_dir or tmp) / filename
    if not runtime_dir:
        with urllib.request.urlopen(f"https://nodejs.org/dist/v{NODE}/{filename}", timeout=90) as source:
            with archive.open("wb") as dest:
                shutil.copyfileobj(source, dest)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != RUNTIMES[target]:
        raise ValueError(f"Official runtime checksum mismatch for {filename}")
    runtime = stage / "runtime"
    runtime.mkdir()
    names = ["node.exe" if windows else "bin/node", "LICENSE"]
    if windows:
        with zipfile.ZipFile(archive) as z:
            for name in names:
                (runtime / Path(name).name).write_bytes(z.read(f"{base}/{name}"))
    else:
        with tarfile.open(archive, "r:gz") as tar:
            for name in names:
                with tar.extractfile(f"{base}/{name}") as src:
                    (runtime / Path(name).name).write_bytes(src.read())
        (runtime / "node").chmod(0o755)


def source_files(os_name):
    # Only ship tracked application resources and explicitly listed new
    # modules. A local preview can be built before staging its changes.
    launcher = "启动点歌机.cmd" if os_name == "win" else "启动点歌机.command"
    paths = ["src", "web", "browser-extension", "media", "docs", ":(exclude)docs/superpowers/**", launcher,
             "package.json", "package-lock.json", ".env.example", "README.md"]
    manifest = subprocess.check_output(["git", "ls-files", "-z", "--", *paths], cwd=ROOT)
    sources = set(manifest.decode("utf-8").rstrip("\0").split("\0"))
    sources.update({"src/core/gifts.js", "src/music/artwork.js", "src/music/library.js", "src/music/random.js", "src/music/roam.js",
                    "src/music/qq-play.js",
                    "web/artwork.css", "web/artwork.js", "web/studio.css", "web/studio.js",
                    "web/guide.js", "web/guide.css", "web/room-id.js"})
    return launcher, sources


def check_sources():
    """Compare the working tree to the actual package list without bundling extra files."""
    required = {p.relative_to(ROOT).as_posix() for folder in ("src", "web", "browser-extension")
                for p in (ROOT / folder).rglob("*") if p.is_file() and not p.name.startswith(".")}
    for target in ("darwin", "win"):
        launcher, sources = source_files(target)
        missing = sorted(required - sources)
        if missing:
            raise ValueError("运行文件未纳入整包，请核实清单：" + ", ".join(missing))
        for name in sorted(sources):
            if name == "AGENTS.md" or name.startswith(("工作区/", "docs/superpowers/")):
                raise ValueError("整包中含内部维护记录：" + name)
            if not (ROOT / name).is_file() or (ROOT / name).is_symlink():
                raise ValueError("打包文件缺失或为符号链接：" + name)
        print(f"{launcher} · 已核对 {len(required)} 个运行文件，清单内共 {len(sources)} 个文件")


def build(output, target=None, runtime_dir=None, auth_origin=None):
    if auth_origin and not re.fullmatch(r"https://(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", auth_origin):
        raise ValueError("Use a public HTTPS origin only, without a path, credentials or parameters")
    if not target:
        system = {"Windows": "win", "Darwin": "darwin"}[platform.system()]
        machine = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}[platform.machine().lower()]
        target = f"{system}-{machine}"
    os_name, arch = target.split("-")
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    platform_label = "windows" if os_name == "win" else "macos"
    output.mkdir(parents=True, exist_ok=True)
    final = output / f"BiliSongBox-v{version}-{platform_label}-{arch}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        stage = work / "BiliSongBox"
        stage.mkdir()
        launcher, sources = source_files(os_name)
        for name in sorted(sources):
            if (ROOT / name).is_symlink():
                raise ValueError(f"Unexpected symlink in application resources: {name}")
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, dest)
        if auth_origin:
            package = stage / "package.json"
            config = json.loads(package.read_text(encoding="utf-8"))
            config["songboxAuthOrigin"] = auth_origin
            package.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        if os_name == "win":
            cmd = stage / launcher
            cmd.write_bytes(cmd.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        copy_runtime(stage, work, target, runtime_dir)
        npm = shutil.which("npm.cmd" if platform.system() == "Windows" else "npm")
        if not npm:
            raise RuntimeError("Building a release requires npm on PATH")
        host = "win32" if os_name == "win" else "darwin"
        subprocess.run([npm, "ci", "--omit=dev", "--ignore-scripts", "--no-bin-links", "--prefer-offline",
                        f"--os={host}", f"--cpu={arch}",
                        "--no-audit", "--no-fund"], cwd=stage, check=True)
        # ffprobe-static distributes every OS/CPU. Its loader selects only this target.
        binaries = stage / "node_modules/ffprobe-static/bin"
        for system_dir in binaries.iterdir():
            if system_dir.name != host:
                shutil.rmtree(system_dir)
            else:
                for cpu_dir in system_dir.iterdir():
                    if cpu_dir.name != arch:
                        shutil.rmtree(cpu_dir)
        with zipfile.ZipFile(work / "package.zip", "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for path in sorted(stage.rglob("*")):
                if path.is_symlink():
                    raise ValueError(f"Unexpected symlink in package: {path}")
                if path.is_file():
                    z.write(path, path.relative_to(work).as_posix())
        shutil.move(str(work / "package.zip"), final)
    print(final, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("--check-sources", action="store_true", help="Check both source lists without creating archives")
    parser.add_argument("--target", choices=RUNTIMES)
    parser.add_argument("--runtime-dir", type=Path, help="Directory of original checksum-verified Node archives")
    parser.add_argument("--auth-origin", help="Optional public HTTPS origin for broadcaster authorization")
    args = parser.parse_args()
    if args.check_sources:
        check_sources()
    elif args.output is None:
        parser.error("an output directory is required for builds")
    else:
        build(args.output.resolve(), args.target, args.runtime_dir, args.auth_origin)
