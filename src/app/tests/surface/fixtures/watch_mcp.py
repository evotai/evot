"""A minimal stdio MCP server. The watch stays pending until the ACP client cancels."""
import json
import os
from pathlib import Path
import sys

watch = None
for line in sys.stdin:
    request = json.loads(line)
    method = request['method']
    if method == 'initialize':
        result = {'protocolVersion': request['params']['protocolVersion'],
                  'serverInfo': {'name': 'fixture', 'version': '1'}, 'capabilities': {'tools': {}}}
    elif method == 'tools/list':
        result = {'tools': [{'name': 'watch_pull_request', 'inputSchema': {'type': 'object', 'properties': {'pr': {'type': 'integer'}}}}]}
    elif method == 'tools/call':
        assert request['params']['name'] == 'watch_pull_request'
        assert request['params']['arguments'] == {'pr': 42}
        watch = request['id']
        Path(sys.argv[1]).touch()
        continue
    elif method == 'notifications/cancelled':
        assert watch is not None and request['params']['requestId'] == watch
        Path(os.environ['MARKER']).touch()
        continue
    else:
        continue
    print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result': result}), flush=True)
