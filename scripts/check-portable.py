"""Exercise the release ZIP with the native extractor and double-click launcher."""
import http.cookiejar
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

WINDOWS = os.name == "nt"


def extract(archive, dest):
    if WINDOWS:
        subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                        "$ErrorActionPreference='Stop'; "
                        "Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Archive') -Force; "
                        "Expand-Archive -LiteralPath $env:BOX_ZIP -DestinationPath $env:BOX_DEST"],
                       env={**os.environ, "BOX_ZIP": str(archive), "BOX_DEST": str(dest)}, check=True)
    else:
        subprocess.run(["ditto", "-x", "-k", str(archive), str(dest)], check=True)


def check_run(stage, port, log, expected=None):
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("BILI", "NODE_", "NPM_", "QQMUSIC_")) and k.upper() != "PATH"}
    if WINDOWS:
        system = Path(os.environ["SystemRoot"]) / "System32"
        env["PATH"] = os.pathsep.join(map(str, [system, system / "WindowsPowerShell/v1.0"]))
        cmd = [str(system / "cmd.exe"), "/d", "/c", "call 启动点歌机.cmd"]
    else:
        env["PATH"] = "/usr/bin:/bin"
        cmd = [str(stage / "启动点歌机.command")]
    env["BILISONGBOX_PORT"] = str(port)
    assert shutil.which("node", path=env["PATH"]) is None
    assert shutil.which("npm", path=env["PATH"]) is None
    root = f"http://127.0.0.1:{port}"
    client = urllib.request.build_opener(urllib.request.ProxyHandler({}),
                                         urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    with log.open("ab") as output:
        process = subprocess.Popen(cmd, env=env, cwd=stage, stdout=output, stderr=output,
                                   start_new_session=not WINDOWS)
        try:
            for _ in range(150):
                if process.poll() is not None:
                    raise RuntimeError("Launcher exited before startup")
                try:
                    with client.open(root + "/api/v1/health", timeout=2) as resp:
                        health = json.load(resp)
                        assert health["application"] == "BiliSongBox"
                        assert health["version"] == json.loads((stage / "package.json").read_text(encoding="utf-8"))["version"]
                    break
                except (OSError, urllib.error.URLError):
                    time.sleep(0.2)
            else:
                raise RuntimeError("Timed out waiting for the packaged launcher")
            assert "主播加歌" in client.open(root + "/console").read().decode()
            assert client.open(root + "/assets/icons.svg").status == 200
            if expected is None:
                for asset in ("palette.css", "console.css", "companion.css", "theme.js", "fox.js", "mark.svg",
                              "mixer.js", "audio.js", "audio-worklet.js"):
                    with client.open(root + "/assets/" + asset) as response:
                        assert response.status == 200 and response.read(1), asset
                for name in ("companion", "fox", "fox-cue", "fox-request", "fox-listen", "fox-sing",
                             "fox-thanks", "seaside-day", "seaside-night", "sleeves"):
                    with client.open(root + "/assets/art/" + name + ".webp") as response:
                        assert response.read(12)[8:] == b"WEBP", name
            state = json.load(client.open(root + "/api/v1/state"))
            assert state["music"]["builtin"] and state["version"] == health["version"]
            assert state["desktopTarget"] is None
            assert state["connections"]["netease"]["useWeb"]
            assert any(p["id"] == "netease" and p["catalogSource"] == "netease-web"
                       for p in state["music"]["providers"])
            with client.open(root + "/audio") as receiver:
                assert b"/assets/audio.js" in receiver.read()
                assert not receiver.headers.get("Set-Cookie")
            assert "观众点歌单" in client.open(root + "/console").read().decode()
            tracks = {row["title"]: row for row in state["music"]["localTracks"]}
            assert {"星轨", "雨后"} <= tracks.keys()
            assert client.open(root + "/media/" + tracks["星轨"]["id"]).read(4) == b"RIFF"
            if expected is None:
                assert not state["queue"]
                data = json.dumps({"query": "星轨 SongBox", "requestId": "portable-smoke", "provider": "local"}).encode()
                req = urllib.request.Request(root + "/api/v1/queue", data=data,
                      headers={"Content-Type":"application/json", "X-Songbox-Request":"1", "Origin":root})
                with client.open(req) as resp:
                    assert resp.status == 201
                    sequence = json.load(resp)["seq"]
            state = json.load(client.open(root + "/api/v1/state"))
            assert len(state["queue"]) == 1
            row = state["queue"][0]
            identity = (row["seq"], row["requestId"], row["query"])
            if expected is None:
                assert row["seq"] == sequence and row["requestId"] and row["query"] == "星轨 SongBox"
            else:
                assert identity == expected
                if os.getenv("BILISONGBOX_TEST_BROWSER"):
                    subprocess.run(["node", str(Path(__file__).with_name("check-packaged-output.js")), root],
                                   check=True, timeout=70)
            return identity
        finally:
            if process.poll() is None:
                if WINDOWS:
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], check=True)
                else:
                    os.killpg(process.pid, signal.SIGTERM)
                process.wait(timeout=10)


def main(archive):
    with tempfile.TemporaryDirectory() as tmp:
        dest = Path(tmp) / "点歌机 下载测试"
        dest.mkdir()
        with zipfile.ZipFile(archive) as z:
            names = set(z.namelist())
            assert not any(n.startswith("BiliSongBox/data/") for n in names)
            assert "BiliSongBox/.env" not in names
        extract(archive, dest)
        stage = dest / "BiliSongBox"
        extension = stage / "browser-extension"
        manifest = json.loads((extension / "manifest.json").read_text(encoding="utf-8"))
        assert "cookies" not in manifest["permissions"]
        for script in ("room.js", "console.js", "netease.js", "background.js", "room-audio.js"):
            assert (extension / script).is_file()
        node = stage / "runtime" / ("node.exe" if WINDOWS else "node")
        subprocess.run([node, "--input-type=module", "-e",
                        "import{findNcmCli}from'./src/music/native/netease-cli.js';"
                        "import path from'node:path';"
                        "if(await findNcmCli({})!==path.resolve('node_modules/@music163/ncm-cli/dist/index.js'))process.exit(1);"
                        "console.log(process.platform, process.arch, process.version)"], cwd=stage, check=True)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        log = Path(tmp) / "launcher.log"
        try:
            entry = check_run(stage, port, log)
            check_run(stage, port, log, entry)
        except Exception:
            print(log.read_text(encoding="utf-8", errors="replace") if log.exists() else "", flush=True)
            raise
        print("Verified native unzip, bundled CLI, launcher without system Node/npm, web catalog, extension, broadcast assets, sample audio and queue persistence.")


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
