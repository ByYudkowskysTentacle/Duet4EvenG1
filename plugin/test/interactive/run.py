#!/usr/bin/env python3
"""Opt-in end-to-end check in a real interactive Claude Code session (needs python3,
the `claude` CLI, and network access for Claude Code's feature flags).

It loads the plugin with --plugin-dir and --dangerously-load-development-channels
plugin:g1@inline in a pseudo-terminal, against a mock model API and mock relay
(mock-api-and-relay.mjs). No real model is called; a throwaway HOME is used and a
dummy API key. It answers the development-channel warning, then checks that:
the channel registered, the instruction reached the model as a <channel> event,
the permission prompt for the reply tool was relayed and allowed through the
channel, and the reply frame reached the relay.

Usage: python3 test/interactive/run.py   (from plugin/, after npm run build)
"""
import json, os, pty, re, select, shutil, signal, socket, subprocess, sys, tempfile, time, fcntl, termios, struct

here = os.path.dirname(os.path.abspath(__file__))
plugin_root = os.path.abspath(os.path.join(here, '..', '..'))
tmp = tempfile.mkdtemp(prefix='g1-interactive-')
home, work, plug = (os.path.join(tmp, d) for d in ('home', 'work', 'plugin'))
os.makedirs(home); os.makedirs(work)
shutil.copytree(plugin_root, plug, ignore=shutil.ignore_patterns('node_modules', 'hooks.json'))
s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close()
url = f'http://127.0.0.1:{port}'
subprocess.run(['node', os.path.join(plug, 'scripts', 'configure-hooks.mjs'), '--url', url, '--out', os.path.join(plug, 'hooks', 'hooks.json')], check=True)
mock_log = open(os.path.join(tmp, 'mock.log'), 'w')
mock = subprocess.Popen(['node', os.path.join(here, 'mock-api-and-relay.mjs'), str(port)], stdout=mock_log, stderr=subprocess.STDOUT,
                        cwd=plugin_root, env={**os.environ, 'DELAY': '6000'})
time.sleep(0.7)

key = 'sk-ant-api03-' + 'x' * 80 + 'ABCDEFGHIJKLMNOPQRST'
json.dump({"hasCompletedOnboarding": True, "theme": "dark", "numStartups": 5,
           "customApiKeyResponses": {"approved": [key[-20:]], "rejected": []},
           "projects": {work: {"hasTrustDialogAccepted": True, "allowedTools": []}}},
          open(os.path.join(home, '.claude.json'), 'w'))
env = {"PATH": os.environ["PATH"], "HOME": home, "TERM": "xterm-256color", "ANTHROPIC_API_KEY": key,
       "ANTHROPIC_BASE_URL": url, "G1_RELAY_URL": url, "G1_COMPUTER_TOKEN": "tok-interactive-123456",
       "DISABLE_AUTOUPDATER": "1"}
args = ["claude", "--plugin-dir", plug, "--dangerously-load-development-channels", "plugin:g1@inline",
        "--permission-mode", "default", "--debug-file", os.path.join(tmp, 'debug.txt')]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(work); os.execvpe(args[0], args, env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
strip = lambda b: re.sub(rb'\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]', b'', b)
buf, answered, t0 = b'', False, time.time()
def done():
    return '"type":"reply"' in open(os.path.join(tmp, 'mock.log')).read()
while time.time() - t0 < 60 and not done():
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: buf += os.read(fd, 65536)
        except OSError: break
        plain = re.sub(r'\s+', '', strip(buf[-20000:]).decode('utf8', 'replace'))
        if not answered and 'Iamusingthisforlocaldevelopment' in plain:
            time.sleep(0.5); os.write(fd, b'\r'); answered = True
time.sleep(1)
for sig in (signal.SIGTERM, signal.SIGKILL):
    try: os.kill(pid, sig); time.sleep(1)
    except ProcessLookupError: pass
mock.terminate()
log = open(os.path.join(tmp, 'mock.log')).read()
debug = open(os.path.join(tmp, 'debug.txt')).read() if os.path.exists(os.path.join(tmp, 'debug.txt')) else ''
checks = {
    'dev-channel warning answered': answered,
    'channel registered': 'Channel notifications registered' in debug,
    'hello sent': '"type":"hello"' in log,
    'instruction acked': '"type":"ack"' in log,
    'model saw <channel> event': 'hasChannel true' in log,
    'permission request relayed': '"type":"permission_request"' in log,
    'verdict matched pending': 'matched pending' in debug,
    'reply frame received': '"type":"reply"' in log,
    'hooks posted with token': 'HOOK UserPromptSubmit  Bearer tok-interactive-123456' in log,
}
for k, v in checks.items(): print(('PASS ' if v else 'FAIL ') + k)
if 'channels feature is not currently available' in debug:
    print('note: Claude Code reported the channels feature unavailable (feature flags not fetched?)')
print('logs:', tmp)
sys.exit(0 if all(checks.values()) else 1)
