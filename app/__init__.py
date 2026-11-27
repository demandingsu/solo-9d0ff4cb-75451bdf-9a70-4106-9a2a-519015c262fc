"""Flask 排查页应用工厂与 HTTP 路由。

现场状态（readings / restarted / touched）保存在服务端内存中，以签名
cookie 中的 case_id 关联。这样“更正某一条读数”在服务端就是一次局部
更新，结构上保证重启状态与其他读数不被覆盖。

响应模式（“沿用 API 默认响应”）：

- 默认（不带任何异步标记）：所有状态变更接口仍在本次请求内跑完
  ``planner.analyze`` 并返回完整 ``analysis``，与旧版响应完全兼容，
  既有脚本/测试无需改动。
- 异步模式（页面使用）：请求带 ``?mode=async`` / 头
  ``X-Response-Mode: async`` / JSON 字段 ``"background": true``
  （或 ``"async": true``）时，保存只做现场写入并立即确认，分析交给
  ``app.jobs.AnalysisHub`` 按会话串行、合并最后状态地后台计算；
  页面通过 ``GET /api/analysis`` 轮询，并用全局唯一 ``state_token``
  对号入座，迟到的旧结论不会被渲染。

注意：内存案例存储仅适合单进程/单 worker 部署（见 Dockerfile/compose）。
"""

from __future__ import annotations

import json
import os
import time
import uuid

from flask import Flask, jsonify, render_template, request, session

from .engine import (
    TableValidationError,
    spent_seconds,
)
from .jobs import AnalysisHub, new_state_token
from .planner import AnalysisError, analyze

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_TABLE_PATH = os.path.join(ROOT_DIR, "data", "black_screen.json")

# case_id -> 案例状态；单进程演示足够，重启容器即清空。
CASES: dict = {}


def load_table_file(path: str):
    with open(path, "r", encoding="utf-8") as fh:
        raw = json.load(fh)
    # 延迟导入避免循环
    from .engine import normalize_table

    return normalize_table(raw)


def new_case(table: dict) -> dict:
    token = new_state_token()
    return {
        "table": table,
        "readings": {},
        "restarted": False,
        # 曾成功录入过非空读数的检查（用于“更正旧读数”与“禁止补做”的判定）
        "touched": [],
        "restart_registered_at": None,
        "created_at": time.time(),
        # ---- 异步分析协议 ----
        # epoch 标识“案例对象这一代”（重置/换表都会换成新对象）；
        # revision 在同一代内单调递增；state_token 是每次保存全局唯一的令牌，
        # 即使换表前后检查 id 完全相同，旧分析也会因 token 不符被丢弃。
        "epoch": uuid.uuid4().hex,
        "revision": 0,
        "state_token": token,
        "job_seq": 0,
        "job_done_seq": 0,
        # idle（尚未请求过）| pending（已排队）| computing | ready | error
        "analysis_status": "idle",
        "analysis": None,
        "analysis_token": None,
        "analysis_error": None,
    }


def create_app(table_path: str | None = None) -> Flask:
    app = Flask(
        __name__,
        template_folder=os.path.join(ROOT_DIR, "templates"),
        static_folder=os.path.join(ROOT_DIR, "static"),
    )
    app.config["MAX_CONTENT_LENGTH"] = 2 * 1024 * 1024
    app.secret_key = os.environ.get("SECRET_KEY", "dev-only-change-me-blackout-diagnostics")

    path = table_path or os.environ.get("FAULT_TABLE_PATH") or DEFAULT_TABLE_PATH
    app.config["FAULT_TABLE_PATH"] = path
    try:
        app.config["DEFAULT_TABLE"] = load_table_file(path)
        app.config["DEFAULT_TABLE_ERROR"] = None
    except (OSError, json.JSONDecodeError, TableValidationError) as exc:  # pragma: no cover
        app.config["DEFAULT_TABLE"] = None
        app.config["DEFAULT_TABLE_ERROR"] = str(exc)

    # 每个 case_id 一个串行 latest-wins worker；case 替换（reset/换表）后
    # 仍由同一个 worker 处理该会话，保证“每会话至多一份计算”。
    hub = AnalysisHub(case_provider=lambda cid: CASES.get(cid))
    app.analysis_hub = hub

    def get_case():
        cid = session.get("case_id")
        case = CASES.get(cid) if cid else None
        if case is None:
            if app.config["DEFAULT_TABLE"] is None:
                return None
            cid = uuid.uuid4().hex
            case = new_case(app.config["DEFAULT_TABLE"])
            CASES[cid] = case
            session["case_id"] = cid
        return case

    def wants_async(json_data=None) -> bool:
        """页面显式选择“快速确认 + 后台算建议”；默认仍走旧的同步完整响应。"""
        if request.args.get("mode") == "async" or request.args.get("async") in ("1", "true", "yes"):
            return True
        if (request.headers.get("X-Response-Mode") or "").strip().lower() in ("async", "background"):
            return True
        if (request.headers.get("X-Analysis-Mode") or "").strip().lower() in ("async", "background"):
            return True
        if isinstance(json_data, dict):
            if json_data.get("background") is True or json_data.get("async") is True:
                return True
        return False

    def base_payload(case: dict) -> dict:
        table = case["table"]
        return {
            "table": table,
            "state": {
                "readings": dict(case["readings"]),
                "restarted": case["restarted"],
                "touched": list(case["touched"]),
                "restart_registered_at": case["restart_registered_at"],
            },
            "spent_seconds": spent_seconds(table, case["readings"], case["restarted"]),
            "server_now": time.time(),
            "epoch": case["epoch"],
            "revision": case["revision"],
            "state_token": case["state_token"],
            "analysis_status": case["analysis_status"],
            "analysis_token": case.get("analysis_token"),
            "analysis_error": case.get("analysis_error"),
        }

    def state_payload(case: dict) -> dict:
        """旧版默认响应：当场同步计算完整 analysis（字段保持不变，仅追加元数据）。"""
        payload = base_payload(case)
        payload["analysis"] = analyze(case["table"], case["readings"], case["restarted"])
        # 本次响应确实携带了与当前 token 对应的最新分析，让默认响应也自洽
        payload["analysis_status"] = "ready"
        payload["analysis_token"] = case["state_token"]
        return payload

    def async_state_payload(case: dict) -> dict:
        """快速确认响应：不跑 analyze；只有与当前 token 对得上的结果才随包给出。"""
        payload = base_payload(case)
        fresh = (
            case.get("analysis_status") == "ready"
            and case.get("analysis_token") == case["state_token"]
        )
        payload["analysis"] = case["analysis"] if fresh else None
        return payload

    def analysis_payload(case: dict) -> dict:
        fresh = (
            case.get("analysis_status") == "ready"
            and case.get("analysis_token") == case["state_token"]
        )
        table = case["table"]
        return {
            "epoch": case["epoch"],
            "revision": case["revision"],
            "state_token": case["state_token"],
            "analysis_status": case["analysis_status"],
            "analysis_token": case.get("analysis_token"),
            "analysis_error": case.get("analysis_error"),
            "analysis": case["analysis"] if fresh else None,
            "spent_seconds": spent_seconds(table, case["readings"], case["restarted"]),
            "server_now": time.time(),
        }

    def unavailable_table_response():
        return jsonify({"error": "默认故障表加载失败：" + str(app.config["DEFAULT_TABLE_ERROR"])}), 500

    # ---------------- 页面 ----------------
    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/healthz")
    def healthz():
        ok = app.config["DEFAULT_TABLE"] is not None
        return jsonify({"ok": ok, "service": "blackout-diagnostics"}), (200 if ok else 500)

    @app.get("/api/table/sample")
    def download_sample():
        """下载服务端载入的 JSON 故障表原样文件（默认即黑屏样例）。"""
        sample_path = app.config["FAULT_TABLE_PATH"]
        if not os.path.isfile(sample_path):
            return jsonify({"error": "样例文件不存在"}), 404
        from flask import send_file

        return send_file(sample_path, mimetype="application/json",
                         as_attachment=request.args.get("download") == "1",
                         download_name=os.path.basename(sample_path))

    # ---------------- 有状态排查流程 ----------------
    @app.get("/api/state")
    def api_state():
        case = get_case()
        if case is None:
            return unavailable_table_response()
        cid = session["case_id"]
        if wants_async():
            hub.request_initial(cid, case)
            cv = hub.condition(cid)
            with cv:
                return jsonify(async_state_payload(case))
        return jsonify(state_payload(case))

    @app.get("/api/analysis")
    def api_analysis():
        """页面轮询的轻量分析状态；按 state_token 对号入座。"""
        case = get_case()
        if case is None:
            return unavailable_table_response()
        cid = session["case_id"]
        hub.request_initial(cid, case)
        cv = hub.condition(cid)
        with cv:
            return jsonify(analysis_payload(case))

    @app.post("/api/analysis/retry")
    def api_analysis_retry():
        """计算失败（或页面判定卡住）后，为当前已保存状态重新排队计算。现场不动。"""
        case = get_case()
        if case is None:
            return unavailable_table_response()
        cid = session["case_id"]
        hub.request_retry(cid, case)
        cv = hub.condition(cid)
        with cv:
            return jsonify(analysis_payload(case))

    @app.put("/api/readings/<check_id>")
    @app.post("/api/readings/<check_id>")
    def api_put_reading(check_id: str):
        case = get_case()
        if case is None:
            return jsonify({"error": "默认故障表不可用"}), 500
        cid = session["case_id"]

        # 先解析请求体（JSON 可重复读取，不影响后面的取值逻辑）
        json_data = request.get_json(silent=True) if request.is_json else None
        async_mode = wants_async(json_data)

        table = case["table"]
        check = next((c for c in table["checks"] if c["id"] == check_id), None)
        if check is None:
            return jsonify({"error": f"检查项 {check_id} 不存在"}), 404

        if request.files and "value" in request.form:
            raw_value = request.form.get("value")
        elif request.is_json:
            data = json_data or {}
            raw_value = data.get("value", "")
        else:
            raw_value = request.form.get("value", request.data.decode("utf-8") if request.data else "")

        if raw_value is None:
            raw_value = ""
        if not isinstance(raw_value, str):
            raw_value = str(raw_value)

        cv = hub.condition(cid)
        with cv:
            # 阶段约束：post 检查必须先重启；pre 检查重启后只允许更正旧读数
            if check["phase"] == "post" and not case["restarted"]:
                return jsonify({
                    "error": f"「{check['name']}」是重启后检查，必须先登记并执行重启。",
                    "code": "POST_NEEDS_RESTART",
                }), 409
            if check["phase"] == "pre" and case["restarted"] and check_id not in case["touched"]:
                return jsonify({
                    "error": f"「{check['name']}」是重启前检查，重启后不能补做；只能更正在重启前已录入的读数。",
                    "code": "PRE_CHECK_MISSED",
                }), 409

            value = raw_value.strip()
            if value == "":
                case["readings"].pop(check_id, None)
            else:
                case["readings"][check_id] = value
                if check_id not in case["touched"]:
                    case["touched"].append(check_id)

            if async_mode:
                hub.commit_locked(case)
                cv.notify_all()
                payload = async_state_payload(case)
        if async_mode:
            hub.ensure_worker(cid)
            return jsonify(payload)
        return jsonify(state_payload(case))

    @app.delete("/api/readings/<check_id>")
    def api_delete_reading(check_id: str):
        case = get_case()
        if case is None:
            return jsonify({"error": "默认故障表不可用"}), 500
        cid = session["case_id"]
        async_mode = wants_async()
        cv = hub.condition(cid)
        with cv:
            case["readings"].pop(check_id, None)
            # touched 保留：清空后重填仍属于对旧记录的更正，而不是重启后补做
            if async_mode:
                hub.commit_locked(case)
                cv.notify_all()
                payload = async_state_payload(case)
        if async_mode:
            hub.ensure_worker(cid)
            return jsonify(payload)
        return jsonify(state_payload(case))

    @app.post("/api/restart")
    def api_restart():
        case = get_case()
        if case is None:
            return jsonify({"error": "默认故障表不可用"}), 500
        cid = session["case_id"]
        json_data = request.get_json(silent=True) if request.is_json else None
        async_mode = wants_async(json_data)

        cv = hub.condition(cid)
        with cv:
            if case["restarted"]:
                return jsonify({
                    "error": "本次排查已经登记过重启，最多只能登记一次。",
                    "code": "RESTART_LIMIT",
                }), 409
            case["restarted"] = True
            case["restart_registered_at"] = time.time()
            if async_mode:
                hub.commit_locked(case)
                cv.notify_all()
                payload = async_state_payload(case)
        if async_mode:
            hub.ensure_worker(cid)
            return jsonify(payload)
        return jsonify(state_payload(case))

    @app.post("/api/reset")
    def api_reset():
        case = get_case()
        if case is None:
            return jsonify({"error": "默认故障表不可用"}), 500
        cid = session.get("case_id")
        async_mode = wants_async(request.get_json(silent=True) if request.is_json else None)

        cv = hub.condition(cid)
        with cv:
            table = case["table"]
            fresh = new_case(table)
            CASES[cid] = fresh
            if async_mode:
                hub.commit_locked(fresh)  # 新 epoch/revision/token，唤醒同会话 worker
                cv.notify_all()
                payload = async_state_payload(fresh)
        if async_mode:
            hub.ensure_worker(cid)
            return jsonify(payload)
        return jsonify(state_payload(CASES[cid]))

    @app.post("/api/table/load")
    def api_table_load():
        """载入维修员自己的 JSON 故障表（JSON body 或 multipart 文件）。"""
        from .engine import normalize_table

        json_data = request.get_json(silent=True) if request.is_json else None
        async_mode = wants_async(json_data)

        raw = None
        if request.files.get("file") is not None:
            try:
                raw = json.load(request.files["file"].stream)
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                return jsonify({"ok": False, "errors": [f"JSON 解析失败：{exc}"]}), 422
        else:
            body = json_data
            if body is None:
                return jsonify({"ok": False, "errors": ["请求体不是合法 JSON"]}), 422
            if isinstance(body, dict) and "table" in body and isinstance(body["table"], (dict, list)):
                raw = body["table"]
            else:
                raw = body

        try:
            table = normalize_table(raw)
        except TableValidationError as exc:
            return jsonify({"ok": False, "errors": exc.errors}), 422

        cid = session.get("case_id") or uuid.uuid4().hex
        session["case_id"] = cid
        cv = hub.condition(cid)
        with cv:
            fresh = new_case(table)
            CASES[cid] = fresh
            if async_mode:
                hub.commit_locked(fresh)
                cv.notify_all()
                payload = async_state_payload(fresh)
                payload["ok"] = True
        if async_mode:
            hub.ensure_worker(cid)
            return jsonify(payload)

        payload = state_payload(CASES[cid])
        payload["ok"] = True
        return jsonify(payload)

    # ---------------- 无状态分析（便于外部系统/自动化测试） ----------------
    @app.post("/api/analyze")
    @app.post("/api/recommend")
    def api_analyze():
        from .engine import normalize_table

        body = request.get_json(silent=True)
        if body is None:
            return jsonify({"error": "请求体必须是 JSON 对象"}), 400

        if body.get("table") is not None:
            try:
                table = normalize_table(body["table"])
            except TableValidationError as exc:
                return jsonify({"error": "故障表不合法", "errors": exc.errors}), 422
        else:
            table = app.config["DEFAULT_TABLE"]
            if table is None:
                return jsonify({"error": "默认故障表不可用"}), 500

        readings = body.get("readings") or {}
        if not isinstance(readings, dict):
            return jsonify({"error": "readings 必须是 {检查id: 读数} 对象"}), 400
        restarted = bool(body.get("restarted", False))
        try:
            analysis = analyze(table, readings, restarted)
        except AnalysisError as exc:
            return jsonify({"error": str(exc)}), 400
        analysis["spent_seconds"] = spent_seconds(table, readings, restarted)
        return jsonify({"table": table, "analysis": analysis})

    @app.errorhandler(413)
    def too_large(_exc):
        return jsonify({"error": "上传内容过大（上限 2MB）"}), 413

    return app
