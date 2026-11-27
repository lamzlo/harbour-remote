#!/usr/bin/env python3
"""Run an isolated OpenSSH forwarding check against Harbour's real demo API."""
import contextlib
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import selectors
import shutil
import socket
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent


def port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


@contextlib.contextmanager
def running(args, **kw):
    proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, **kw)
    try:
        yield proc
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(4)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        if proc.stdout:
            proc.stdout.close()


def reachable(proc, target):
    until = time.monotonic() + 6
    while proc.poll() is None and time.monotonic() < until:
        try:
            with socket.create_connection(('127.0.0.1', target), timeout=.2):
                return
        except OSError:
            time.sleep(.05)
    raise RuntimeError('The isolated listener failed to start.')


def main():
    sshd = shutil.which('sshd') or '/usr/sbin/sshd'
    if not Path(sshd).is_file():
        raise RuntimeError('OpenSSH server required for this optional integration check')
    if os.getuid() == 0:
        raise RuntimeError('Run this isolated check as an ordinary user.')
    user = pwd.getpwuid(os.getuid()).pw_name
    # OpenSSH StrictModes checks every ancestor of AuthorizedKeysFile. A
    # private directory inside the usual world-writable /tmp does not suffice.
    base = None
    candidates = [Path(os.environ['TMPDIR'])] if os.environ.get('TMPDIR') else [ROOT, *ROOT.parents]
    for candidate in candidates:
        candidate = candidate.resolve()
        if candidate.stat().st_uid != os.getuid() or not os.access(candidate, os.W_OK):
            continue
        if all(p.stat().st_uid in (0, os.getuid()) and not (p.stat().st_mode & 0o022)
               for p in [candidate, *candidate.parents]):
            base = candidate
            break
    if base is None:
        raise RuntimeError('Set TMPDIR to an owned writable directory with owner-only write permissions on it and all ancestors.')
    with tempfile.TemporaryDirectory(prefix='harbour-ssh-check-', dir=base) as tmp:
        d = Path(tmp).resolve()
        assert d.parent == base and d.name.startswith('harbour-ssh-check-')
        env = {'PATH': os.environ['PATH'], 'LC_ALL': 'C'}
        for name in ['host', 'client']:
            subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(d / name)], env=env, check=True, timeout=8)
        agent_port, ssh_port, local_port = port(), port(), port()
        assert len({agent_port, ssh_port, local_port}) == 3
        known = d / 'known_hosts'
        known.write_text(f'[127.0.0.1]:{ssh_port} ' + (d / 'host.pub').read_text())
        config = d / 'sshd_config'
        config.write_text(f'''ListenAddress 127.0.0.1
Port {ssh_port}
PidFile {d / 'pid'}
HostKey {d / 'host'}
AuthorizedKeysFile {d / 'client.pub'}
AllowUsers {user}
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitRootLogin no
AllowAgentForwarding no
AllowTcpForwarding local
PermitOpen 127.0.0.1:{agent_port}
X11Forwarding no
MaxSessions 0
''')
        daemonargs = [sshd, '-D', '-e', '-f', str(config)]
        def request(method, path, token=None, body=None):
            conn = http.client.HTTPConnection('127.0.0.1', local_port, timeout=3)
            headers = {'Authorization': 'Bearer ' + token} if token else {}
            if body is not None:
                headers.update({'Content-Type': 'application/json', 'Idempotency-Key': str(uuid.uuid4())})
            try:
                conn.request(method, path, None if body is None else json.dumps(body).encode(), headers)
                res = conn.getresponse()
                return res.status, json.loads(res.read())
            finally:
                conn.close()
        with (d / 'logs').open('w+') as logs:
            try:
                with contextlib.ExitStack() as stack:
                    demo = stack.enter_context(running(['node', str(ROOT / 'bin/harbour.mjs'), 'demo', '--port', str(agent_port)], env=env, stdout=subprocess.PIPE, stderr=logs))
                    out = b''
                    until = time.monotonic() + 6
                    with selectors.DefaultSelector() as sel:
                        sel.register(demo.stdout, selectors.EVENT_READ)
                        while time.monotonic() < until and not re.search(rb'hb1_[A-Za-z0-9_-]{43}', out):
                            if not sel.select(.25):
                                continue
                            part = os.read(demo.stdout.fileno(), 2048)
                            if not part:
                                break
                            out += part
                    match = re.search(rb'hb1_[A-Za-z0-9_-]{43}', out)
                    if not match:
                        raise RuntimeError('The isolated demo Host did not initialize.')
                    token = match.group().decode('ascii')
                    daemon = stack.enter_context(running(daemonargs, env=env, stdout=subprocess.DEVNULL, stderr=logs))
                    reachable(daemon, ssh_port)
                    ssh = ['ssh', '-F', '/dev/null', '-NT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'ForwardAgent=no', '-o', 'UpdateHostKeys=no', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', f'UserKnownHostsFile={known}', '-o', 'ExitOnForwardFailure=yes', '-i', str(d / 'client'), '-p', str(ssh_port), '-L', f'127.0.0.1:{local_port}:127.0.0.1:{agent_port}', user + '@127.0.0.1']
                    client = stack.enter_context(running(ssh, env=env, stdout=subprocess.DEVNULL, stderr=logs))
                    reachable(client, local_port)
                    assert request('GET', '/v1/me')[0] == 401
                    assert request('GET', '/v1/me', token)[1]['device']['scope'] == 'control'
                    path = '/v1/workspaces/demo/sessions'
                    status, created = request('POST', path, token, {})
                    assert status == 200 and created['state'] == 'done'
                    session = path + '/' + created['result']['sessionId']
                    assert request('POST', session + '/messages', token, {'text': 'through SSH'})[1]['state'] == 'done'
                    items = request('GET', session + '/history', token)[1]['items']
                    assert items[0]['text'] == 'through SSH' and len(items) == 2
                print('PASS: verified host key, SSH -L, unauthenticated 401, device scope, create, send and history')
            except Exception:
                logs.flush()
                logs.seek(0)
                print(logs.read()[-3000:])
                raise


if __name__ == '__main__':
    main()
