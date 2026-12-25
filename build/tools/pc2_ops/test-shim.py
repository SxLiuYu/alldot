import json, time, urllib.request
body = {"model": "charlie-brain", "messages": [{"role": "user", "content": "你好，简单说一句你是谁"}]}
op = urllib.request.build_opener(urllib.request.ProxyHandler({}))
req = urllib.request.Request("http://127.0.0.1:18802/v1/chat/completions", data=json.dumps(body, ensure_ascii=False).encode("utf-8"), headers={"Content-Type": "application/json"}, method="POST")
t = time.time()
with op.open(req, timeout=90) as r:
    d = json.loads(r.read().decode("utf-8"))
print("took=%.2fs" % (time.time() - t))
print("reply=" + d["choices"][0]["message"]["content"][:300])
