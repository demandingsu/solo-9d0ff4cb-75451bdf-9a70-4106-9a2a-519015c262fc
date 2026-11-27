"""后台分析调度测试：快速确认、每会话串行、合并最后状态、旧 token 丢弃、
换表/重置串台防护、失败保留现场与重试。"""

import threading
import time

import pytest

from app import create_app
from app.planner import analyze as real_analyze


def tiny_raw(title="接口测试表", value_a="x", value_b="y"):
    return {
        "title": title,
        "restart_seconds": 8,
        "faults": [{"id": "A", "name": "甲"}, {"id": "B", "name": "乙"}],
        "checks": [
            {"id": "p", "name": "重启前检查", "phase": "pre", "seconds": 4,
             "expected": {"A": value_a, "B": value_b}},
            {"id": "q", "name": "重启后检查", "phase": "post", "seconds": 6,
             "expected": {"A": "u", "B": "v"}},
        ],
    }


@pytest.fixture()
def app():
    application = create_app()
    application.config.update(TESTING=True)
    # 测试不使用环境里的延迟/失败钩子
    application.analysis_hub.delay_seconds = 0
    application.analysis_hub._fail_left = 0
    return application


@pytest.fixture()
def client(app):
    with app.test_client() as c:
        yield c


def wait_status(client, *statuses, timeout=5.0):
    deadline = time.monotonic() + timeout
    body = None
    while time.monotonic() < deadline:
        r = client.get("/api/analysis")
        assert r.status_code == 200
        body = r.get_json()
        if body["analysis_status"] in statuses:
            return body
        time.sleep(0.02)
    raise AssertionError(f"分析状态未进入 {statuses}，最后状态：{body and body['analysis_status']}")


class BlockingAnalyze:
    """可闸门控制的假 analyze：第一次调用阻塞，记录并发度与每次入参。"""

    def __init__(self, block_first=True):
        self.entered = threading.Event()
        self.release = threading.Event()
        self.calls = []
        self.active = 0
        self.max_active = 0
        self._lock = threading.Lock()
        self.block_first = block_first

    def __call__(self, table, readings, restarted):
        with self._lock:
            self.calls.append({
                "title": table["title"],
                "readings": dict(readings),
                "restarted": bool(restarted),
            })
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            first = len(self.calls) == 1
        if first and self.block_first:
            self.entered.set()
            assert self.release.wait(timeout=5)
        try:
            return real_analyze(table, readings, restarted)
        finally:
            with self._lock:
                self.active -= 1


def test_async_put_ack_is_immediate_and_then_ready(app, client):
    client.post("/api/table/load", json=tiny_raw())  # 默认同步载入
    slow = BlockingAnalyze()
    app.analysis_hub.analyze_fn = slow

    t0 = time.monotonic()
    r = client.put("/api/readings/p?mode=async", json={"value": "x"})
    elapsed = time.monotonic() - t0
    assert r.status_code == 200
    assert elapsed < 1.0, f"异步确认不应等待分析，实际 {elapsed:.3f}s"
    body = r.get_json()
    assert body["analysis_status"] in ("pending", "computing")
    assert body["state"]["readings"] == {"p": "x"}
    assert body["analysis"] is None
    token = body["state_token"]
    assert token

    assert slow.entered.wait(timeout=2)
    slow.release.set()

    final = wait_status(client, "ready")
    assert final["state_token"] == token
    assert final["analysis_token"] == token
    assert final["analysis"]["status"] == "single"
    assert final["analysis"]["candidate_ids"] == ["A"]


def test_multiple_changes_while_computing_coalesce_to_last_state(app, client):
    client.post("/api/table/load", json=tiny_raw())
    gate = BlockingAnalyze()
    app.analysis_hub.analyze_fn = gate

    # 第一次保存触发计算 #1 并让它阻塞在分析函数内
    r = client.put("/api/readings/p?mode=async", json={"value": "y"})
    token1 = r.get_json()["state_token"]
    assert gate.entered.wait(timeout=2)

    # 计算期间连续多次变更（录入 -> 改值 -> 清空 -> 再录入最后状态 x）
    for value in ("x", "y", "", "x"):
        rr = client.put("/api/readings/p?mode=async", json={"value": value})
        assert rr.status_code == 200
        assert rr.get_json()["analysis_status"] == "pending"
    client.post("/api/restart?mode=async", json={})  # 重启也算一次变更

    gate.release.set()

    final = wait_status(client, "ready")
    # 最后保存的状态：p=x 且已重启
    assert final["state_token"] != token1
    assert final["analysis_token"] == final["state_token"]
    assert final["analysis"]["restarted"] is True
    assert final["analysis"]["candidate_ids"] == ["A"]

    # #1 是过期状态（p=y 未重启），结果必须被丢弃；之后只补算最后状态一次
    assert len(gate.calls) == 2, f"应当只跑 2 次（旧 + 最后状态），实际 {len(gate.calls)}"
    assert gate.calls[0]["readings"] == {"p": "y"}
    assert gate.calls[0]["restarted"] is False
    assert gate.calls[1]["readings"] == {"p": "x"}
    assert gate.calls[1]["restarted"] is True
    assert gate.max_active == 1


def test_clear_reading_immediate_and_coalesced(app, client):
    client.post("/api/table/load", json=tiny_raw())
    gate = BlockingAnalyze()
    app.analysis_hub.analyze_fn = gate

    client.put("/api/readings/p?mode=async", json={"value": "x"})
    assert gate.entered.wait(timeout=2)
    client.delete("/api/readings/p?mode=async")
    gate.release.set()

    final = wait_status(client, "ready")
    state_body = client.get("/api/state?mode=async").get_json()
    assert state_body["state"]["readings"] == {}
    # 空读数 -> 两个候选，推荐 p
    assert final["analysis"]["candidate_ids"] == ["A", "B"]
    assert len(gate.calls) == 2
    assert gate.calls[1]["readings"] == {}


def test_reset_during_compute_discards_old_result(app, client):
    client.post("/api/table/load", json=tiny_raw())
    gate = BlockingAnalyze()
    app.analysis_hub.analyze_fn = gate

    client.put("/api/readings/p?mode=async", json={"value": "x"})
    assert gate.entered.wait(timeout=2)

    rr = client.post("/api/reset?mode=async")
    new_epoch = rr.get_json()["epoch"]
    assert rr.get_json()["state"]["readings"] == {}

    gate.release.set()
    final = wait_status(client, "ready")
    state_body = client.get("/api/state?mode=async").get_json()
    assert final["epoch"] == new_epoch
    assert state_body["state"]["readings"] == {}
    assert final["analysis_token"] == final["state_token"]
    assert final["analysis"]["candidate_ids"] == ["A", "B"]


def test_table_swap_with_same_check_ids_discards_old_analysis(app, client):
    # 第一张表
    client.post("/api/table/load", json=tiny_raw(title="旧表"))
    gate = BlockingAnalyze()
    app.analysis_hub.analyze_fn = gate

    client.put("/api/readings/p?mode=async", json={"value": "x"})
    assert gate.entered.wait(timeout=2)
    assert gate.calls[0]["title"] == "旧表"

    # 换成第二张表：检查 id 仍然叫 p/q，但预期完全不同（p 只有 B 吃 "zzz"）
    table2 = tiny_raw(title="新表-同检查编号", value_a="aaa", value_b="zzz")
    rr = client.post("/api/table/load?mode=async", json=table2)
    assert rr.status_code == 200
    new_token = rr.get_json()["state_token"]
    assert rr.get_json()["table"]["title"] == "新表-同检查编号"

    gate.release.set()
    final = wait_status(client, "ready")
    assert final["state_token"] == new_token
    assert final["analysis_token"] == new_token
    # 新表空状态：推荐 p（两候选），且后续若录入 zzz 应识别为 B —— 证明用的是新表规则
    assert final["analysis"]["recommendation"]["check"]["id"] == "p"

    r = client.put("/api/readings/p?mode=async", json={"value": "zzz"})
    tok = r.get_json()["state_token"]
    final2 = wait_status(client, "ready")
    # gate 已放行首次阻塞，后续调用不再阻塞
    assert final2["state_token"] == tok
    assert final2["analysis"]["candidate_ids"] == ["B"]
    # 第二次及以后的计算用的必须是新表
    later_titles = {c["title"] for c in gate.calls[1:]}
    assert "新表-同检查编号" in later_titles


def test_analysis_failure_preserves_saved_state_and_retry_recovers(app, client):
    client.post("/api/table/load", json=tiny_raw())

    calls = {"n": 0}

    def flaky(table, readings, restarted):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("boom-simulated")
        return real_analyze(table, readings, restarted)

    app.analysis_hub.analyze_fn = flaky

    r = client.put("/api/readings/p?mode=async", json={"value": "x"})
    saved_token = r.get_json()["state_token"]

    err = wait_status(client, "error")
    assert err["state_token"] == saved_token
    assert "boom-simulated" in err["analysis_error"]
    assert err["analysis"] is None

    # 现场读数仍在
    state = client.get("/api/state?mode=async").get_json()
    assert state["state"]["readings"] == {"p": "x"}
    assert state["state_token"] == saved_token

    # 重试当前状态（token 不变），第二次计算成功
    rr = client.post("/api/analysis/retry")
    assert rr.status_code == 200
    ok = wait_status(client, "ready")
    assert ok["state_token"] == saved_token
    assert ok["analysis_token"] == saved_token
    assert ok["analysis"]["candidate_ids"] == ["A"]
    assert calls["n"] == 2


def test_retry_endpoint_reenqueues_even_without_error(app, client):
    client.post("/api/table/load", json=tiny_raw())
    body = client.post("/api/analysis/retry").get_json()
    # 极小表计算极快，响应时可能已从 pending 推进到 ready
    assert body["analysis_status"] in ("pending", "computing", "ready")
    final = wait_status(client, "ready")
    assert final["analysis"]["status"] == "ready"


def test_two_sessions_compute_independently_and_serially_within_session(app):
    c1 = app.test_client()
    c2 = app.test_client()
    c1.post("/api/table/load", json=tiny_raw(title="会话1"))
    c2.post("/api/table/load", json=tiny_raw(title="会话2"))

    gate = BlockingAnalyze()
    app.analysis_hub.analyze_fn = gate

    c1.put("/api/readings/p?mode=async", json={"value": "x"})
    assert gate.entered.wait(timeout=2)
    # 会话 2 应当能并行进入自己的计算（全局不是一把大锁）
    c2.put("/api/readings/p?mode=async", json={"value": "y"})
    deadline = time.monotonic() + 2
    while len(gate.calls) < 2 and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(gate.calls) == 2
    assert gate.max_active == 2  # 不同会话允许并发

    gate.release.set()
    # 同一会话内的串行保证已由 coalesce 用例的 max_active == 1 覆盖
    for c, cid in ((c1, "A"), (c2, "B")):
        final = None
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            b = c.get("/api/analysis").get_json()
            if b["analysis_status"] == "ready":
                final = b
                break
            time.sleep(0.02)
        assert final is not None
        assert final["analysis"]["candidate_ids"] == [cid]
