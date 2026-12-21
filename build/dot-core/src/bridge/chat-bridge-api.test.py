#!/usr/bin/env python3
"""平板聊天页桥版本的 Python 侧验收：调 node 跑标记块 + 假 fetch，不打服务。

跑法：python -I build/dot-core/src/bridge/chat-bridge-api.test.py
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CHAT_HTML = HERE / "chat.html"
BEGIN = "/* dot:bridge-api (begin) */"
END = "/* dot:bridge-api (end) */"

PROBE = r"""
const fs = require('fs');
const html = fs.readFileSync(process.argv[2], 'utf8');
const begin = '/* dot:bridge-api (begin) */';
const end = '/* dot:bridge-api (end) */';
const a = html.indexOf(begin), b = html.indexOf(end);
if (a < 0 || b <= a) throw new Error('missing dot:bridge-api block');
const block = html.slice(a + begin.length, b);
const calls = [];
const fakeFetch = (url, opts) => { calls.push({url, opts}); return Promise.resolve({ok:true}); };
const make = (search) => new Function('BASE', 'bridgeToken', 'location', 'fetch',
  block + '\nreturn { bridgeApi, bridgePath, bridgeFetch };')('/dot', 'tok', {search}, fakeFetch);
(async () => {
  const out = {
    versions: ['', '?api=v2', '?api=v1', '?api=V1', '?api=typo'].map(s => make(s).bridgeApi()),
    paths: ['', '?api=v1'].map(s => make(s).bridgePath('/bridge/v2/cost/summary?days=7')),
    otherPath: make('').bridgePath('/api/token/rotate'),
  };
  await make('').bridgeFetch('/bridge/v2/settings', {method:'POST', body:'{"auto_approve_max_tier":1}'});
  out.v2 = calls[0];
  await make('?api=v1').bridgeFetch('/bridge/v2/settings', {method:'POST', body:'{}'});
  out.v1 = calls[1];
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


class ChatBridgeApiTest(unittest.TestCase):
    def test_default_v2_and_v1_fallback_with_fake_fetch(self) -> None:
        html = CHAT_HTML.read_text(encoding="utf-8")
        self.assertIn(BEGIN, html)
        self.assertIn(END, html)
        with tempfile.TemporaryDirectory() as d:
            probe = Path(d) / "probe.cjs"
            probe.write_text(PROBE, encoding="utf-8")
            node = shutil.which("node") or "node"
            r = subprocess.run([node, str(probe), str(CHAT_HTML)], capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0, r.stderr)
            out = json.loads(r.stdout)

        self.assertEqual(out["versions"], ["v2", "v2", "v1", "v2", "v2"])
        self.assertEqual(out["paths"], ["/bridge/v2/cost/summary?days=7", "/bridge/cost/summary?days=7"])
        self.assertEqual(out["otherPath"], "/api/token/rotate")
        self.assertEqual(out["v2"]["url"], "/dot/bridge/v2/settings")
        self.assertEqual(out["v2"]["opts"]["method"], "POST")
        self.assertEqual(out["v2"]["opts"]["body"], '{"auto_approve_max_tier":1}')
        self.assertEqual(out["v2"]["opts"]["headers"]["x-dot-bridge-token"], "tok")
        self.assertEqual(out["v1"]["url"], "/dot/bridge/settings")


if __name__ == "__main__":
    unittest.main()
