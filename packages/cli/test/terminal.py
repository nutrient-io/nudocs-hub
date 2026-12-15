"""Give the executable one PTY while preserving separately captured stdout and stderr."""

import errno
import os
import pty
import subprocess
import sys
import termios
import time

mode, *command = sys.argv[1:]
master, slave = pty.openpty()
attributes = termios.tcgetattr(slave)
attributes[1] &= ~termios.OPOST
termios.tcsetattr(slave, termios.TCSANOW, attributes)

with subprocess.Popen(
    command,
    stdin=slave if mode == "stdin" else subprocess.DEVNULL,
    stdout=slave if mode == "stdout" else None,
) as child:
    if mode == "stdin":
        data = sys.stdin.buffer.read()
        # Wait until the executable has disabled echo, then type the token.
        deadline = time.monotonic() + 5
        while termios.tcgetattr(slave)[3] & termios.ECHO:
            if child.poll() is not None or time.monotonic() >= deadline:
                if child.poll() is None:
                    child.kill()
                raise RuntimeError("CLI did not disable terminal echo")
            time.sleep(0.01)
        os.write(master, data + b"\n")
    if mode == "stdin":
        status = child.wait()
        if not termios.tcgetattr(slave)[3] & termios.ECHO:
            raise RuntimeError("CLI left terminal echo disabled")
    os.close(slave)
    output = sys.stdout.buffer if mode == "stdout" else sys.stderr.buffer
    while True:
        try:
            chunk = os.read(master, 8192)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        output.write(chunk)
    os.close(master)
    sys.exit(status if mode == "stdin" else child.wait())
