"""A pane can close after its CLI exits while its relay still drains output."""

import hashlib
import json
import os
from pathlib import Path
import select
import signal
import sys
import tempfile
import time


# The leader's same-group child keeps its PTY open and ignores HUP. Queue
# enough output after the release byte to keep the relay draining while this
# controller deliberately stops reading the outer PTY.
PAYLOAD = r"""import os, signal, sys, tty
signal.signal(signal.SIGHUP, signal.SIG_IGN)
tty.setraw(0)
descendant = os.fork()
if descendant == 0:
    while True:
        signal.pause()
os.write(1, ('late-hup-fixture:%s:%s\n' % (os.getpid(), descendant)).encode())
os.read(0, 1)
output = memoryview(b'x' * 32768)
while output:
    output = output[os.write(1, output):]
sys.exit(23)
"""


def proc_fields(pid):
    try:
        return Path('/proc/{}/stat'.format(pid)).read_text().rsplit(')', 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        # Linux can open the stat entry just before exit and return ESRCH on read.
        return []


def is_live(fields):
    return bool(fields) and fields[0] != 'Z'


def wait_until(check, message, timeout=5):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        result = check()
        if result:
            return result
        time.sleep(.005)
    raise AssertionError(message)


def run_scenario(binary, root, hangup):
    plan_dir = Path(tempfile.mkdtemp(prefix='botmux-psr-', dir=root))
    plan_path = str(plan_dir / 'plan.json')
    plan = json.dumps({'bin': sys.executable, 'args': ['-c', PAYLOAD]}).encode()
    Path(plan_path).write_bytes(plan)
    os.chmod(plan_path, 0o600)
    digest = hashlib.sha256(plan).hexdigest()
    relay, master = os.forkpty()
    if relay == 0:
        os.execv(binary, [binary, '__program-status-relay', digest, plan_path])

    descendant = None
    descendant_birth = None
    exit_status = None
    try:
        data = b''
        until = time.monotonic() + 5
        while b'\n' not in data and time.monotonic() < until:
            if select.select([master], [], [], .05)[0]:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                data += chunk
        assert data.startswith(b'late-hup-fixture:'), data
        leader, descendant = map(int, data.strip().split(b':')[1:])
        fields = proc_fields(descendant)
        assert is_live(fields) and int(fields[2]) == leader and int(fields[3]) == leader, fields
        descendant_birth = fields[19]
        assert os.readlink('/proc/{}/exe'.format(relay)) == '/memfd:botmux-program-status-relay-native-v1 (deleted)'
        os.write(master, b'x')
        wait_until(lambda: not is_live(proc_fields(leader)), 'CLI leader did not exit')
        assert is_live(proc_fields(relay)), 'relay left before its output drained'
        assert is_live(proc_fields(descendant)), 'descendant must be alive before hangup'
        if hangup:
            os.kill(relay, signal.SIGHUP)

        def poll_exit():
            pid, status = os.waitpid(relay, os.WNOHANG)
            return (pid, status) if pid else None

        _, exit_status = wait_until(poll_exit, 'relay did not exit after its bounded drain')
        assert os.WIFEXITED(exit_status) and os.WEXITSTATUS(exit_status) == 23, exit_status
        if hangup:
            wait_until(lambda: not is_live(proc_fields(descendant)), 'late HUP left a same-group descendant alive')
        else:
            assert is_live(proc_fields(descendant)), 'normal exit unexpectedly killed the descendant'
    finally:
        if descendant_birth:
            fields = proc_fields(descendant)
            if is_live(fields) and fields[19] == descendant_birth:
                try:
                    os.kill(descendant, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        os.close(master)
        if exit_status is None:
            try:
                os.kill(relay, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(relay, 0)


assert sys.platform.startswith('linux') and os.environ.get('BOTMUX_FENCED_RUN') == '1', 'use the Linux repository fence'
assert len(sys.argv) == 2, 'usage: smoke-native-status-relay-late-hup.py <compiled binary>'
with tempfile.TemporaryDirectory(prefix='botmux-late-hup-') as root:
    binary = os.path.abspath(sys.argv[1])
    run_scenario(binary, root, hangup=False)
    run_scenario(binary, root, hangup=True)
print('Native relay drains and exits 23; late HUP cleans up the live descendant')
