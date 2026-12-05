"""疑似端末でコマンドを動かし、[y/N] が出たら決めた入力を送る。gate の端末での動きを確かめるテスト用。

使い方: python3 pty-run.py <y|n|ctrl-c> <コマンド...>
終了コードはコマンドの終了コード。端末に出た文字は標準出力に出す。
"""
import os
import pty
import sys
import time

answer, command = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)

out = b""
deadline = time.time() + 10
while time.time() < deadline and b"[y/N]" not in out:
    try:
        out += os.read(fd, 1024)
    except OSError:
        break
os.write(fd, b"\x03" if answer == "ctrl-c" else answer.encode() + b"\r")
while True:
    try:
        chunk = os.read(fd, 1024)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors="replace").replace("\r", ""))
sys.exit(os.waitstatus_to_exitcode(status))
