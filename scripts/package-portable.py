"""Build a portable release for the current OS and CPU using a clean npm install."""
import argparse
import hashlib
import json
import platform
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


def copy_runtime(stage, tmp, target):
    base = f"node-v{NODE}-{target}"
    windows = target.startswith("win-")
    filename = base + (".zip" if windows else ".tar.gz")
    archive = tmp / filename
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


def build(output):
    os_name = {"Windows": "win", "Darwin": "darwin"}[platform.system()]
    arch = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}[platform.machine().lower()]
    target = f"{os_name}-{arch}"
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    platform_label = "windows" if os_name == "win" else "macos"
    output.mkdir(parents=True, exist_ok=True)
    final = output / f"BiliSongBox-v{version}-{platform_label}-{arch}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        stage = work / "BiliSongBox"
        stage.mkdir()
        # Only ship committed application resources, never a working database or .env.
        launcher = "启动点歌机.cmd" if os_name == "win" else "启动点歌机.command"
        paths = ["src", "web", "browser-extension", "media", "docs", launcher,
                 "package.json", "package-lock.json", ".env.example", "README.md"]
        manifest = subprocess.check_output(["git", "ls-files", "-z", "--", *paths], cwd=ROOT)
        for name in manifest.decode("utf-8").rstrip("\0").split("\0"):
            dest = stage / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / name, dest)
        if os_name == "win":
            cmd = stage / launcher
            cmd.write_bytes(cmd.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        copy_runtime(stage, work, target)
        npm = shutil.which("npm.cmd" if os_name == "win" else "npm")
        if not npm:
            raise RuntimeError("Building a release requires npm on PATH")
        subprocess.run([npm, "ci", "--omit=dev", "--ignore-scripts", "--no-bin-links",
                        "--no-audit", "--no-fund"], cwd=stage, check=True)
        # ffprobe-static distributes every OS/CPU. Its loader selects only this target.
        binaries = stage / "node_modules/ffprobe-static/bin"
        host = "win32" if os_name == "win" else "darwin"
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
    parser.add_argument("output", type=Path)
    build(parser.parse_args().output.resolve())
