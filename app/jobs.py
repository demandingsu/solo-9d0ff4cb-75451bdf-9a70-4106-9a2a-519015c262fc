"""每个排查会话（case_id）串行、“只算最后状态”的后台分析调度。

设计要点（对应“一次只跑一份后台计算、连续变更只算最后保存的状态、
迟到的旧结论不能出现、失败可重试当前状态”）：

- 每个 case_id 只有一个守护 worker 线程，因此同一会话至多有一份
  ``planner.analyze`` 在跑；不同会话互不阻塞。
- 每次现场保存都会生成全局唯一的 ``state_token`` 并递增 ``job_seq``。
  worker 被唤醒后总是快照“当前最新”的 case 状态；计算期间若又有保存，
  当前结果完成后会因为 token 过期而被整体丢弃，并立刻对最新状态再算一次。
- 分析结果只在 ``state_token`` 仍一致时发布，所以迟到的旧结论/建议
  （包括换表前后检查 id 恰好相同的情况）不可能写到新状态上。
- 计算抛错时只写 ``analysis_status='error'`` / ``analysis_error``，
  readings / restarted / touched 等现场数据完全不动；``/api/analysis/retry``
  会为当前 token 重新排队一次计算。

``ANALYSIS_DELAY_MS`` / ``ANALYSIS_FAIL_TIMES`` 环境变量是自检/演示钩子：
前者让每次计算额外等待若干毫秒（模拟慢推荐），后者让前 N 次计算抛错，
便于在真实浏览器里验证“计算中 / 失败保留现场 / 重试”。
"""

from __future__ import annotations

import logging
import os
import threading
import time
import uuid
from typing import Callable, Optional

log = logging.getLogger("blackout.jobs")


def compute_analysis(table, readings, restarted):
    """运行推荐规则。

    每次调用时再按模块属性取 ``app.planner.analyze``，这样测试用
    ``monkeypatch.setattr("app.planner.analyze", ...)`` 注入的慢/假实现
    也会被后台 worker 看到（推荐规则本身保持原样，不在此复制）。
    """
    from .planner import analyze

    return analyze(table, readings, restarted)


def new_state_token() -> str:
    """全局唯一状态令牌；换表/重置产生新 epoch + 新 token，杜绝 id 相同导致的串台。"""
    return uuid.uuid4().hex


def _env_float_ms(name: str) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return 0.0
    try:
        return max(0.0, float(raw)) / 1000.0
    except ValueError:
        return 0.0


def _env_int(name: str) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return 0
    try:
        return max(0, int(raw))
    except ValueError:
        return 0


class AnalysisHub:
    """按 case_id 串行的 latest-wins 分析执行器。"""

    def __init__(
        self,
        case_provider: Callable[[str], Optional[dict]],
        analyze_fn: Optional[Callable] = None,
        delay_seconds: Optional[float] = None,
        fail_times: Optional[int] = None,
    ):
        self._case_provider = case_provider
        self.analyze_fn = analyze_fn or compute_analysis
        # 自检钩子（测试也可直接改这两个属性）
        self.delay_seconds = (
            _env_float_ms("ANALYSIS_DELAY_MS") if delay_seconds is None else delay_seconds
        )
        self._fail_left = _env_int("ANALYSIS_FAIL_TIMES") if fail_times is None else fail_times
        self._fail_lock = threading.Lock()

        self._registry_lock = threading.Lock()
        self._conditions: dict[str, threading.Condition] = {}
        self._workers: set[str] = set()

    # ---------------- 条件变量 / worker 生命周期 ----------------
    def condition(self, cid: str) -> threading.Condition:
        """返回该会话专用的 Condition（底层是 RLock，可在路由里重入）。"""
        with self._registry_lock:
            cv = self._conditions.get(cid)
            if cv is None:
                cv = threading.Condition()
                self._conditions[cid] = cv
            return cv

    def ensure_worker(self, cid: str) -> None:
        with self._registry_lock:
            if cid in self._workers:
                return
            self._workers.add(cid)
        thread = threading.Thread(
            target=self._worker_main,
            args=(cid,),
            name=f"analysis-worker-{cid[:8]}",
            daemon=True,
        )
        thread.start()

    # ---------------- 状态变更入口（均为非阻塞） ----------------
    @staticmethod
    def commit_locked(case: dict) -> str:
        """在持有 ``condition(cid)`` 时调用：把“刚改完的现场”标记为最新待算状态。"""
        case["revision"] = int(case.get("revision", 0)) + 1
        token = new_state_token()
        case["state_token"] = token
        case["job_seq"] = int(case.get("job_seq", 0)) + 1
        # 新保存必然使上一轮结论失效：先进入 pending，由调用方负责 notify。
        case["analysis_status"] = "pending"
        case["analysis_error"] = None
        return token

    def commit(self, cid: str, case: dict) -> str:
        """便捷方法：加锁、提交新状态、唤醒 worker。"""
        cv = self.condition(cid)
        with cv:
            token = self.commit_locked(case)
            cv.notify_all()
        self.ensure_worker(cid)
        return token

    def request_initial(self, cid: str, case: dict) -> None:
        """页面首次拉取状态时，为从未排队过分析的案例启动首轮计算。"""
        cv = self.condition(cid)
        kick = False
        with cv:
            if case.get("analysis_status") == "idle":
                case["job_seq"] = int(case.get("job_seq", 0)) + 1
                case["analysis_status"] = "pending"
                kick = True
                cv.notify_all()
        if kick:
            self.ensure_worker(cid)

    def request_retry(self, cid: str, case: dict) -> None:
        """为当前 state_token 重新排队一次计算（无论之前是 error 还是卡住）。"""
        cv = self.condition(cid)
        with cv:
            case["job_seq"] = int(case.get("job_seq", 0)) + 1
            case["analysis_status"] = "pending"
            case["analysis_error"] = None
            cv.notify_all()
        self.ensure_worker(cid)

    # ---------------- 测试钩子 ----------------
    def _simulated_delay_and_failure(self) -> None:
        if self.delay_seconds:
            time.sleep(self.delay_seconds)
        with self._fail_lock:
            if self._fail_left > 0:
                self._fail_left -= 1
                left = self._fail_left
            else:
                left = None
        if left is not None:
            raise RuntimeError(f"ANALYSIS_FAIL_TIMES 自检钩子触发（本次之后剩余 {left} 次）")

    # ---------------- 后台 worker ----------------
    def _worker_main(self, cid: str) -> None:
        cv = self.condition(cid)
        while True:
            with cv:
                while True:
                    case = self._case_provider(cid)
                    if case is None:
                        # 案例已被彻底移除：收掉线程（reset/换表是替换对象，不会走到这里）
                        with self._registry_lock:
                            self._workers.discard(cid)
                        return
                    if int(case.get("job_seq", 0)) != int(case.get("job_done_seq", 0)):
                        break
                    cv.wait()

                seq = int(case["job_seq"])
                token = case["state_token"]
                # 在锁内快照，锁外跑 DP，避免阻塞保存请求。
                table = case["table"]
                readings = dict(case["readings"])
                restarted = bool(case["restarted"])
                case["analysis_status"] = "computing"

            started = time.monotonic()
            try:
                self._simulated_delay_and_failure()
                result = self.analyze_fn(table, readings, restarted)
            except Exception as exc:  # noqa: BLE001 - 任何失败都要落到 error 状态供重试
                log.exception("analysis job failed for case %s token %s", cid, token)
                with cv:
                    current = self._case_provider(cid)
                    if current is case and case.get("state_token") == token:
                        # 只推进本轮 seq：若计算期间又排了 retry（job_seq 更大），
                        # 循环会立刻为同一 token 再试一次，而不是把重试合并掉。
                        case["job_done_seq"] = seq
                        if int(case.get("job_seq", seq)) == seq:
                            # 没有更新的排队请求：公开错误、保留现场，等待页面 retry。
                            case["analysis_status"] = "error"
                            case["analysis_error"] = str(exc) or exc.__class__.__name__
                    elif current is case:
                        # 已有更新的保存：本次错误过期，只推进本轮 seq，立刻转去算最新状态。
                        case["job_done_seq"] = seq
                    # current is not case：reset/换表已替换案例对象，旧对象一律不再写入。
                continue

            elapsed = time.monotonic() - started
            with cv:
                current = self._case_provider(cid)
                if current is case and case.get("state_token") == token:
                    # token 对得上才允许发布——这是“迟到旧结论不得出现”的总闸门。
                    case["analysis"] = result
                    case["analysis_token"] = token
                    case["analysis_status"] = "ready"
                    case["analysis_error"] = None
                    # 同一 token 期间堆积的 retry/重复唤醒，结果仍可复用，直接合并掉。
                    case["job_done_seq"] = int(case.get("job_seq", seq))
                    log.info("analysis ready case=%s token=%s in %.3fs", cid, token[:8], elapsed)
                elif current is case:
                    # 计算期间来了新保存：丢弃旧结果，下一轮只算最新状态。
                    case["job_done_seq"] = seq
                    log.info("discard stale analysis case=%s token=%s", cid, token[:8])
                # current is not case：换表/重置后的新对象与本结果无关，整体丢弃。
