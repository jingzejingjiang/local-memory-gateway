"""Exercise the real transport and SQLite backend in a fresh, disposable home."""
import concurrent.futures
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

src = Path(__file__).resolve().parent
home = Path(tempfile.mkdtemp(prefix="memory-smoke-"))
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
env = dict(os.environ, MEMORY_HOME=str(home), MEMORY_SHARED_PORT=str(port),
           MEMORY_PROFILE="daily", MEMORY_PYTHON=sys.executable, MEMORY_IDLE_MS="1500")
(home / "memory.settings.json").write_text('{"compactTokenizer":true,"quickIdleMs":1200,"embeddingThreads":4}', encoding="utf8")
cli = ["node", str(src / "memory.mjs")]
log = home / "logs" / "lazy-memory-mcp.events.log"
base = f"http://127.0.0.1:{port}"
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def events():
    return [json.loads(line) for line in log.read_text("utf8").splitlines()]


def rpc(method, params=None, bridge=False):
    # Deliberately reuse this ID across clients.
    body = json.dumps(dict(jsonrpc="2.0", id=7, method=method, params=params or {})).encode()
    if bridge:
        cmd = ([env["MEMORY_TEST_BRIDGE"]] if env.get("MEMORY_TEST_BRIDGE")
               else ["node", str(src / "memory-stdio.mjs")])
        raw = subprocess.check_output(cmd,
                                      env=env, input=body+b"\n", timeout=45)
    else:
        req = urllib.request.Request(base + "/mcp", body, {"Content-Type": "application/json"})
        with opener.open(req, timeout=45) as response:
            raw = response.read()
    reply = json.loads(raw)
    assert reply["id"] == 7 and "result" in reply, reply.get("error")
    assert not reply["result"].get("isError"), method
    return reply["result"]


def store(suffix):
    return rpc("tools/call", dict(name="memory_store", arguments=dict(
        content="星舟Probe93 " + suffix, metadata=dict(tags="demo", type="decision"),
        conversation_id="smoke-test")))


def search(bridge=False, **extra):
    result = rpc("tools/call", dict(name="memory_search", arguments=dict(
        query="星舟Probe93", **extra)), bridge)
    return result["content"][0]["text"]


def health():
    with opener.open(base + "/healthz", timeout=2) as response:
        return json.load(response)


def stopped(name):
    return any(x["event"] == name+"-stop" and x["reason"] == "IDLE" for x in events())


subprocess.run(cli + ["init"], env=env, check=True, timeout=70)
subprocess.run(cli + ["doctor"], env=env, check=True, timeout=15, stdout=subprocess.PIPE)
proc = subprocess.Popen(cli + ["serve"], env=env)
try:
    for _ in range(100):
        if log.exists() and "proxy-ready" in log.read_text("utf8"):
            break
        assert proc.poll() is None
        time.sleep(.05)
    assert proc.poll() is None and log.exists()
    assert rpc("initialize")["serverInfo"]["name"] == "memory"
    assert len(rpc("tools/list")["tools"]) == 6
    assert rpc("ping") == {}
    assert all(e["event"] == "proxy-ready" for e in events())
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        futures = [pool.submit(store, "蓝色标记"), pool.submit(rpc, "tools/call",
                   {"name": "memory_list", "arguments": {"page_size": 1}})]
        for f in futures:
            assert f.result()["content"]
    assert sum(e["event"] == "backend-ready" for e in events()) == 1
    assert "蓝色标记" in search(True)
    assert "红色标记" not in search()
    store("红色标记")
    assert "红色标记" in search(True)
    assert health()["fast"] == 3
    assert "星舟Probe93" in search(mode="hybrid")
    for _ in range(9):
        time.sleep(.25)
        assert "蓝色标记" in search()
    assert stopped("backend") and not stopped("quick")
    time.sleep(1.6)
    assert stopped("quick")
    assert "红色标记" in search(mode="hybrid")
    assert sum(e["event"] == "backend-ready" for e in events()) == 2
    time.sleep(2)
    subprocess.run(cli + ["index-check"], env=env, check=True, timeout=15)
    assert health()["failed"] == 0
    assert "Probe93" not in log.read_text("utf8")
    print("PASS fresh init, HTTP + stdio, shared cold start, cache invalidation, hybrid, idle and restart")
finally:
    proc.terminate()
    proc.wait(timeout=10)
