# /// script
# dependencies = ["asyncssh>=2.20,<3"]
# ///
"""uv run cli/scripts/sandbox-ssh-smoke.py: fake allocation, real loopback OpenSSH exec."""
import asyncio
import json
import os
from pathlib import Path
import tempfile

import asyncssh

CLIENT = """
import { sandboxGuide } from './src/features/sandbox/guide.ts';
import { sandboxSsh } from './src/features/sandbox/ssh.ts';
const target = {id: '0123456789abcdef', name: 'smoke', state: 'running'};
let created = false;
const api = async (path, body) => {
  if (path === '/api/images') return [{name:'smoke-image', cpu:2, memory:1024, available:true, disks:[32]}];
  if (!created && path === '/api/machines' && body.name === target.name) { created = true; return target; }
  if (created && path === `/api/machines/${target.id}/ssh`) {
    await Bun.write(process.env.TEST_KEY_FILE, body.publicKey);
    return JSON.parse(process.env.TEST_ENDPOINT);
  }
  throw Error('Unexpected control plane request');
};
const guide = sandboxGuide(async ({questions}) => questions.map(q => ({answer:q.header === 'Sandbox' ? 'Confirm' : q.options[0].label})), async () => api,
  (api, id, command) => sandboxSsh(api, id, command, '127.0.0.1'));
const reply = await guide.dispatch({tool_name:'sandbox_propose', tool_call_id:'smoke', arguments:{target:'new', name:'smoke', command:'printf sandbox-ok'}});
console.log(reply.content[0].text);
process.exitCode = reply.is_error ? 1 : 0;
"""


async def smoke(keyfile):
    class Gateway(asyncssh.SSHServer):
        def begin_auth(self, username):
            return True

        def public_key_auth_supported(self):
            return True

        def validate_public_key(self, username, key):
            return username == 'gh_42.0123456789abcdef' and key == asyncssh.read_public_key(keyfile)

    async def process(request):
        # A test endpoint, not a shell on the developer's computer.
        if request.command != 'printf sandbox-ok':
            request.exit(2)
            return
        proc = await asyncio.create_subprocess_exec('printf', 'sandbox-ok', stdout=asyncio.subprocess.PIPE)
        stdout, _ = await proc.communicate()
        request.stdout.write(stdout.decode())
        request.exit(proc.returncode)

    key = asyncssh.generate_private_key('ssh-ed25519')
    async with asyncssh.listen('127.0.0.1', 0, server_factory=Gateway, server_host_keys=[key],
                               process_factory=process) as listener:
        endpoint = {'host': '127.0.0.1', 'port': listener.get_port(), 'user': 'gh_42.0123456789abcdef',
                    'hostKey': key.export_public_key().decode().strip()}
        proc = await asyncio.create_subprocess_exec('bun', '-e', CLIENT, cwd=Path(__file__).resolve().parents[1],
            env={**os.environ, 'TEST_ENDPOINT': json.dumps(endpoint), 'TEST_KEY_FILE': str(keyfile)},
            stdout=asyncio.subprocess.PIPE)
        try:
            stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=30)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        print(stdout.decode(), end='')
        if proc.returncode or b'SSH exit 0\nsandbox-ok\n' not in stdout:
            raise SystemExit('SSH smoke failed')


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as temp:
        asyncio.run(smoke(Path(temp) / 'authorized.pub'))
