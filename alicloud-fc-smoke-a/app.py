# -*- coding: utf-8 -*-
"""阿里云 A：FC Web(Python3.10) → Tablestore 隔离 CRUD。仅用函数角色 STS，无长期 AK。

Endpoint 配置（优先 OTS_ENDPOINT，兼容旧键 OTSENDPOINT）：
- 公网回退值（仅人工回退用，失败时绝不静默自动切回）：见 OTS_ENDPOINT_PUBLIC_ROLLBACK
- 经典网内网候选：OTS_ENDPOINT_INTERNAL_CANDIDATE
- VPC 候选：OTS_ENDPOINT_VPC_CANDIDATE
"""
from __future__ import print_function

import gzip
import json
import os
import sys
import time
import uuid
from datetime import datetime, timezone

_VENDOR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor")
if _VENDOR not in sys.path:
    sys.path.insert(0, _VENDOR)
# WebIDE 部署后需显式加入 flatbuffer，否则 import dataprotocol 失败
_FLATBUFFER = os.path.join(_VENDOR, "tablestore", "flatbuffer")
if _FLATBUFFER not in sys.path:
    sys.path.insert(0, _FLATBUFFER)

from flask import Flask, request, jsonify
from tablestore import (
    OTSClient,
    Row,
    Condition,
    OTSServiceError,
    SingleColumnCondition,
    ComparatorType,
)

app = Flask(__name__)

# —— 响应 gzip（唯一变量；不改同步业务 JSON）——
# 环境变量回退：RESPONSE_GZIP=0|false|off → 关闭（无需回滚代码）
# 默认开启：部署本文件后生效；未部署则线上仍无压缩。
def _env_flag(name, default_true=True):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return bool(default_true)
    return str(raw).strip().lower() not in ("0", "false", "off", "no")


def _env_int(name, default):
    try:
        return int(str(os.environ.get(name, default)).strip())
    except Exception:
        return int(default)


RESPONSE_GZIP_ENABLED = _env_flag("RESPONSE_GZIP", True)
# 小响应原样（meta ~0.4KB、health ~0.6KB）；仅压缩达到阈值的正文
RESPONSE_GZIP_MIN_BYTES = max(0, _env_int("RESPONSE_GZIP_MIN_BYTES", 1024))
# level=1：优先同步延迟（AMB ~2MB 约 20ms）；可用 RESPONSE_GZIP_LEVEL=6 换更高压缩比
RESPONSE_GZIP_LEVEL = min(9, max(1, _env_int("RESPONSE_GZIP_LEVEL", 1)))
RESPONSE_GZIP_DEBUG = _env_flag("RESPONSE_GZIP_DEBUG", False)

OTS_INSTANCE = os.environ.get("OTSINSTANCE", "execsmokea")
OTS_TABLE = os.environ.get("OTSTABLE", "aliyun_exec_smoke_a")

# 人工快速回退公网时使用；业务失败路径禁止自动切回此值
OTS_ENDPOINT_PUBLIC_ROLLBACK = "https://execsmokea.cn-hangzhou.ots.aliyuncs.com"
# 同地域已解析确认的候选（实例 execsmokea / cn-hangzhou）
OTS_ENDPOINT_INTERNAL_CANDIDATE = "https://execsmokea.cn-hangzhou.ots-internal.aliyuncs.com"
OTS_ENDPOINT_VPC_CANDIDATE = "https://execsmokea.cn-hangzhou.vpc.tablestore.aliyuncs.com"


def _read_configured_ots_endpoint():
    """优先 OTS_ENDPOINT；兼容历史 OTSENDPOINT；都未设时用公网默认（未切换前兼容）。"""
    raw = os.environ.get("OTS_ENDPOINT")
    if raw is None or not str(raw).strip():
        raw = os.environ.get("OTSENDPOINT")
    if raw is None or not str(raw).strip():
        return OTS_ENDPOINT_PUBLIC_ROLLBACK
    return str(raw).strip().rstrip("/")


def classify_ots_endpoint_type(endpoint):
    """返回 public | internal | vpc | unknown（供日志与 /health，不只打印 URL）。"""
    ep = str(endpoint or "").lower()
    if ".vpc.tablestore.aliyuncs.com" in ep:
        return "vpc"
    if "ots-internal.aliyuncs.com" in ep:
        return "internal"
    if ".ots.aliyuncs.com" in ep or ".tablestore.aliyuncs.com" in ep:
        return "public"
    return "unknown"


OTS_ENDPOINT = _read_configured_ots_endpoint()
OTS_ENDPOINT_TYPE = classify_ots_endpoint_type(OTS_ENDPOINT)

_client = None


def _log_endpoint_boot():
    try:
        print(
            "[ots-endpoint] type=%s endpoint=%s instance=%s table=%s "
            "(no silent public fallback on failure)"
            % (OTS_ENDPOINT_TYPE, OTS_ENDPOINT, OTS_INSTANCE, OTS_TABLE)
        )
    except Exception:
        pass


_log_endpoint_boot()


def _now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _cred_snapshot():
    ak = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_ID") or os.environ.get("ACCESS_KEY_ID")
    sk = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_SECRET") or os.environ.get("ACCESS_KEY_SECRET")
    token = os.environ.get("ALIBABA_CLOUD_SECURITY_TOKEN") or os.environ.get("SECURITY_TOKEN")
    return {
        "hasAccessKeyId": bool(ak),
        "hasAccessKeySecret": bool(sk),
        "hasSecurityToken": bool(token),
        "stsMode": bool(ak and sk and token),
    }


def _read_sts_creds():
    ak = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_ID") or os.environ.get("ACCESS_KEY_ID")
    sk = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_SECRET") or os.environ.get("ACCESS_KEY_SECRET")
    token = os.environ.get("ALIBABA_CLOUD_SECURITY_TOKEN") or os.environ.get("SECURITY_TOKEN")
    if not ak or not sk:
        raise RuntimeError("missing STS AK env from function role")
    if not token:
        raise RuntimeError("missing SECURITY_TOKEN — role STS required; no long-term AccessKey")
    return ak, sk, token


def _make_ots_client(endpoint):
    ak, sk, token = _read_sts_creds()
    return OTSClient(
        endpoint,
        ak,
        sk,
        OTS_INSTANCE,
        sts_token=token,
        socket_timeout=20,
        max_connection=4,
    )


def get_ots_client():
    """使用配置的唯一 Endpoint；连接/读写失败时不静默改用公网。"""
    global _client
    if _client is not None:
        return _client
    _client = _make_ots_client(OTS_ENDPOINT)
    try:
        print(
            "[ots-endpoint] client_init ok type=%s endpoint=%s"
            % (OTS_ENDPOINT_TYPE, OTS_ENDPOINT)
        )
    except Exception:
        pass
    return _client


def _endpoint_info_dict():
    return {
        "otsEndpoint": OTS_ENDPOINT,
        "otsEndpointType": OTS_ENDPOINT_TYPE,
        "otsInstance": OTS_INSTANCE,
        "otsTable": OTS_TABLE,
        "publicRollbackEndpoint": OTS_ENDPOINT_PUBLIC_ROLLBACK,
        "internalCandidateEndpoint": OTS_ENDPOINT_INTERNAL_CANDIDATE,
        "vpcCandidateEndpoint": OTS_ENDPOINT_VPC_CANDIDATE,
        "envKeys": {
            "OTS_ENDPOINT": bool(str(os.environ.get("OTS_ENDPOINT") or "").strip()),
            "OTSENDPOINT": bool(str(os.environ.get("OTSENDPOINT") or "").strip()),
            "RESPONSE_GZIP": bool(str(os.environ.get("RESPONSE_GZIP") or "").strip()),
        },
        "silentPublicFallback": False,
        "responseGzip": {
            "enabled": bool(RESPONSE_GZIP_ENABLED),
            "minBytes": int(RESPONSE_GZIP_MIN_BYTES),
            "level": int(RESPONSE_GZIP_LEVEL),
            "debug": bool(RESPONSE_GZIP_DEBUG),
            "note": "compress at Flask after_request; CDT bills wire bytes after Content-Encoding",
        },
    }


def _client_accepts_gzip():
    ae = (request.headers.get("Accept-Encoding") or "").lower()
    # 标准 token 匹配，避免误伤 guzip 之类
    for part in ae.split(","):
        token = part.strip().split(";")[0].strip()
        if token == "gzip" or token == "*":
            return True
    return False


def _content_type_compressible(content_type):
    ct = (content_type or "").lower().split(";")[0].strip()
    if not ct:
        return False
    if ct == "application/json" or ct.endswith("+json"):
        return True
    if ct.startswith("text/"):
        return True
    return False


def _ensure_vary_accept_encoding(resp):
    """缓存/代理需区分编码；多次 after_request 不重复追加。"""
    vary = resp.headers.get("Vary")
    if not vary:
        resp.headers["Vary"] = "Accept-Encoding"
        return
    parts = [p.strip() for p in str(vary).split(",") if p.strip()]
    if not any(p.lower() == "accept-encoding" for p in parts):
        parts.append("Accept-Encoding")
        resp.headers["Vary"] = ", ".join(parts)


def _maybe_gzip_response(resp):
    """
    仅压缩：开关开 + 客户端 Accept-Encoding: gzip + 可压缩类型 + 达到字节阈值。
    已有 Content-Encoding / 压缩后不更小 / 异常 → 原样回退。
    不改 JSON 业务字段；浏览器 fetch 会自动解压。
    """
    if not RESPONSE_GZIP_ENABLED:
        return resp
    try:
        if getattr(resp, "direct_passthrough", False):
            return resp
    except Exception:
        pass
    if resp.headers.get("Content-Encoding"):
        _ensure_vary_accept_encoding(resp)
        return resp
    if not _content_type_compressible(resp.headers.get("Content-Type")):
        return resp
    if not _client_accepts_gzip():
        _ensure_vary_accept_encoding(resp)
        return resp
    try:
        data = resp.get_data()
    except Exception:
        return resp
    if not data:
        return resp
    raw_len = len(data)
    if raw_len < RESPONSE_GZIP_MIN_BYTES:
        _ensure_vary_accept_encoding(resp)
        return resp
    t0 = time.time()
    try:
        compressed = gzip.compress(data, compresslevel=RESPONSE_GZIP_LEVEL)
    except Exception as e:
        try:
            print("[response-gzip] compress fail → passthrough: %s" % e)
        except Exception:
            pass
        _ensure_vary_accept_encoding(resp)
        return resp
    compress_ms = int((time.time() - t0) * 1000)
    if len(compressed) >= raw_len:
        _ensure_vary_accept_encoding(resp)
        if RESPONSE_GZIP_DEBUG:
            resp.headers["X-Response-Gzip"] = "skipped-no-gain"
            resp.headers["X-Response-Gzip-Raw"] = str(raw_len)
        return resp
    resp.set_data(compressed)
    resp.headers["Content-Encoding"] = "gzip"
    resp.headers["Content-Length"] = str(len(compressed))
    _ensure_vary_accept_encoding(resp)
    if RESPONSE_GZIP_DEBUG:
        resp.headers["X-Response-Gzip"] = "1"
        resp.headers["X-Response-Gzip-Ms"] = str(compress_ms)
        resp.headers["X-Response-Gzip-Raw"] = str(raw_len)
        resp.headers["X-Response-Gzip-Wire"] = str(len(compressed))
    return resp


def _row_to_dict(row):
    if row is None:
        return None
    out = {"id": None, "attrs": {}}
    for k, v in row.primary_key or []:
        if k == "id":
            out["id"] = v
        else:
            out["attrs"][k] = v
    for item in row.attribute_columns or []:
        out["attrs"][item[0]] = item[1]
    return out


def _error_response(err, status=500):
    body = {
        "ok": False,
        "errorType": type(err).__name__,
        "error": str(err),
        "otsEndpointType": OTS_ENDPOINT_TYPE,
        "otsEndpoint": OTS_ENDPOINT,
    }
    if isinstance(err, OTSServiceError):
        body["httpStatus"] = getattr(err, "http_status", None)
        body["errorCode"] = getattr(err, "code", None)
        body["requestId"] = getattr(err, "request_id", None)
    return jsonify(body), status


@app.after_request
def add_cors_and_maybe_gzip(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,PATCH,DELETE,OPTIONS"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type,Authorization"
    # 暴露诊断头（仅 debug 时存在）；不影响业务
    expose = resp.headers.get("Access-Control-Expose-Headers") or ""
    extra = "X-Response-Gzip, X-Response-Gzip-Ms, X-Response-Gzip-Raw, X-Response-Gzip-Wire"
    if expose:
        resp.headers["Access-Control-Expose-Headers"] = expose + ", " + extra
    else:
        resp.headers["Access-Control-Expose-Headers"] = extra
    return _maybe_gzip_response(resp)


@app.route("/", methods=["GET"])
def root():
    body = {
        "service": "exec-smoke-a",
        "phase": "A",
        "credentials": _cred_snapshot(),
    }
    body.update(_endpoint_info_dict())
    return jsonify(body)


@app.route("/health", methods=["GET"])
def health():
    body = {
        "ok": True,
        "credentials": _cred_snapshot(),
        # 部署核对：Forge 文档的 POST 已要求 cas_version 条件更新。未部署本文件时线上没有该字段。
        "forgeCas": True,
    }
    body.update(_endpoint_info_dict())
    return jsonify(body)


@app.route("/admin/ots-endpoint-probe", methods=["GET", "POST", "OPTIONS"])
def ots_endpoint_probe():
    """
    在不切换当前业务 Endpoint 的前提下，从 FC 内探测候选内网/VPC 是否可达。
    query/body: target=internal|vpc|public|<full-url>
    成功标准：能完成一次 get_row（404/not_found 也算网络与签名成功）。
    """
    if request.method == "OPTIONS":
        return ("", 204)
    target = ""
    if request.method == "POST":
        body = request.get_json(silent=True) or {}
        target = str(body.get("target") or "").strip()
    if not target:
        target = str(request.args.get("target") or "internal").strip()

    if target == "internal":
        probe_ep = OTS_ENDPOINT_INTERNAL_CANDIDATE
    elif target == "vpc":
        probe_ep = OTS_ENDPOINT_VPC_CANDIDATE
    elif target == "public":
        probe_ep = OTS_ENDPOINT_PUBLIC_ROLLBACK
    elif target.startswith("https://"):
        probe_ep = target.rstrip("/")
    else:
        return jsonify({
            "ok": False,
            "error": "bad target; use internal|vpc|public|https://...",
            "activeEndpointType": OTS_ENDPOINT_TYPE,
        }), 400

    probe_type = classify_ots_endpoint_type(probe_ep)
    doc_id = "aliyun-meta-v1-domains-default-room"
    report = {
        "ok": False,
        "probeTarget": target,
        "probeEndpoint": probe_ep,
        "probeEndpointType": probe_type,
        "activeEndpoint": OTS_ENDPOINT,
        "activeEndpointType": OTS_ENDPOINT_TYPE,
        "docId": doc_id,
        "note": "probe does not change active OTS client; no silent fallback",
    }
    t0 = time.time()
    try:
        print(
            "[ots-endpoint] probe_start type=%s endpoint=%s"
            % (probe_type, probe_ep)
        )
        client = _make_ots_client(probe_ep)
        _, row, _ = client.get_row(OTS_TABLE, [("id", doc_id)], None, None, 1)
        data = _row_to_dict(row)
        report["ok"] = True
        report["rowFound"] = bool(data and data.get("id") is not None)
        report["ms"] = int((time.time() - t0) * 1000)
        print(
            "[ots-endpoint] probe_ok type=%s ms=%s rowFound=%s"
            % (probe_type, report["ms"], report["rowFound"])
        )
        return jsonify(report), 200
    except Exception as e:
        report["ms"] = int((time.time() - t0) * 1000)
        report["errorType"] = type(e).__name__
        report["error"] = str(e)
        if isinstance(e, OTSServiceError):
            report["httpStatus"] = getattr(e, "http_status", None)
            report["errorCode"] = getattr(e, "code", None)
            report["requestId"] = getattr(e, "request_id", None)
            # 鉴权/权限类错误也说明网络已通到 OTS
            if getattr(e, "http_status", None) in (403, 404) or getattr(e, "code", None):
                report["networkReachableLikely"] = True
        print(
            "[ots-endpoint] probe_fail type=%s err=%s"
            % (probe_type, report.get("error"))
        )
        return jsonify(report), 500


@app.route("/smoke", methods=["OPTIONS"])
@app.route("/smoke/<path:_any>", methods=["OPTIONS"])
def smoke_options(_any=None):
    return ("", 204)


@app.route("/smoke/_selftest", methods=["GET", "POST"])
def smoke_selftest():
    doc_id = "aliyun-smoke-a-" + uuid.uuid4().hex[:12]
    report = {
        "ok": False,
        "docId": doc_id,
        "endpoint": OTS_ENDPOINT,
        "otsEndpointType": OTS_ENDPOINT_TYPE,
        "instance": OTS_INSTANCE,
        "table": OTS_TABLE,
        "credentials": _cred_snapshot(),
        "steps": [],
        "longTermAccessKeyUsed": False,
    }
    t_all = time.time()

    def step(name, fn):
        t0 = time.time()
        entry = {"name": name, "ok": False, "ms": 0}
        try:
            entry["result"] = fn()
            entry["ok"] = True
        except Exception as e:
            entry["errorType"] = type(e).__name__
            entry["error"] = str(e)
            if isinstance(e, OTSServiceError):
                entry["errorCode"] = getattr(e, "code", None)
                entry["httpStatus"] = getattr(e, "http_status", None)
        entry["ms"] = int((time.time() - t0) * 1000)
        report["steps"].append(entry)
        return entry["ok"]

    try:
        client = get_ots_client()
    except Exception as e:
        report["steps"].append({
            "name": "init_client", "ok": False,
            "errorType": type(e).__name__, "error": str(e),
        })
        report["totalMs"] = int((time.time() - t_all) * 1000)
        return jsonify(report), 500

    def do_post():
        row = Row([("id", doc_id)], [
            ("payload", json.dumps({"hello": "aliyun-a", "n": 1}, ensure_ascii=False)),
            ("updated_at", _now_iso()),
            ("phase", "A"),
        ])
        client.put_row(OTS_TABLE, row, Condition("EXPECT_NOT_EXIST"))
        return {"id": doc_id}

    def do_get1():
        _, row, _ = client.get_row(OTS_TABLE, [("id", doc_id)], None, None, 1)
        data = _row_to_dict(row)
        if not data or data.get("id") != doc_id:
            raise RuntimeError("get after post: row missing")
        return data

    def do_patch():
        row = Row([("id", doc_id)], {
            "put": [
                ("payload", json.dumps({"hello": "aliyun-a", "n": 2, "patched": True}, ensure_ascii=False)),
                ("updated_at", _now_iso()),
            ]
        })
        client.update_row(OTS_TABLE, row, Condition("EXPECT_EXIST"))
        return {"id": doc_id, "n": 2}

    def do_get2():
        _, row, _ = client.get_row(OTS_TABLE, [("id", doc_id)], None, None, 1)
        data = _row_to_dict(row)
        payload = data["attrs"].get("payload") if data else None
        if not payload or "patched" not in str(payload):
            raise RuntimeError("get after patch: payload not updated")
        return data

    def do_delete():
        client.delete_row(OTS_TABLE, Row([("id", doc_id)]), Condition("IGNORE"))
        return {"deleted": doc_id}

    def do_get3():
        _, row, _ = client.get_row(OTS_TABLE, [("id", doc_id)], None, None, 1)
        if row is not None and getattr(row, "primary_key", None):
            raise RuntimeError("get after delete: row still exists")
        return {"exists": False}

    step("POST", do_post)
    step("GET", do_get1)
    step("PATCH", do_patch)
    step("GET2", do_get2)
    step("DELETE", do_delete)
    step("GET3_absent", do_get3)

    report["ok"] = all(s.get("ok") for s in report["steps"])
    report["totalMs"] = int((time.time() - t_all) * 1000)
    report["testRowDeleted"] = any(s.get("name") == "DELETE" and s.get("ok") for s in report["steps"])
    return jsonify(report), (200 if report["ok"] else 500)


FORGE_DOC_PREFIX = "aliyun-forge-real-v1-"
CAS_VERSION_COLUMN = "cas_version"


class CasConflict(Exception):
    """条件更新未命中。禁止退化为无条件 put_row。"""


def _doc_requires_cas(doc_id):
    return str(doc_id or "").startswith(FORGE_DOC_PREFIX)


def _parse_expected_version(body):
    if not isinstance(body, dict) or "expectedVersion" not in body:
        return None
    raw = body.get("expectedVersion")
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return False
    if isinstance(raw, float) and not raw.is_integer():
        return False
    version = int(raw)
    if version < 0:
        return False
    return version


def _is_condition_fail(err):
    code = str(getattr(err, "code", "") or "")
    if code in ("OTSConditionCheckFail", "OTSObjectAlreadyExist"):
        return True
    text = str(err)
    return "OTSConditionCheckFail" in text or "OTSObjectAlreadyExist" in text


def _cas_columns(payload_text, new_version):
    return [
        ("payload", payload_text),
        ("updated_at", _now_iso()),
        ("phase", "A"),
        (CAS_VERSION_COLUMN, int(new_version)),
    ]


def _column_equals(expected, pass_if_missing):
    return SingleColumnCondition(
        CAS_VERSION_COLUMN,
        int(expected),
        ComparatorType.EQUAL,
        pass_if_missing=bool(pass_if_missing),
    )


def _conflict_response():
    """409 不附带正文。客户端必须重新 GET，不能拿冲突响应覆盖本地合并。"""
    return jsonify({
        "ok": False,
        "error": "conflict",
        "code": "conflict",
        "otsEndpointType": OTS_ENDPOINT_TYPE,
    }), 409


def _cas_required_response():
    return jsonify({
        "ok": False,
        "error": "cas_required",
        "code": "cas_required",
        "otsEndpointType": OTS_ENDPOINT_TYPE,
    }), 409


def _commit_response(doc_id, cas_version, created):
    return jsonify({
        "ok": True,
        "committed": True,
        "id": doc_id,
        "casVersion": int(cas_version),
        "otsEndpointType": OTS_ENDPOINT_TYPE,
    }), (201 if created else 200)


def _write_cas(client, doc_id, payload_text, expected):
    """
    原子条件写入。版本列只由服务端递增，不读取 payload 里的时间戳。
    expected==0：行不存在则创建为 1；行已存在则仅当 cas_version 缺失或为 0 时写成 1。
    expected>0：仅当 cas_version 等于 expected 时写成 expected+1。
    条件失败抛 CasConflict，调用方不得改用 Condition(IGNORE)。
    """
    expected = int(expected)
    new_version = expected + 1
    cols = _cas_columns(payload_text, new_version)
    if expected == 0:
        try:
            client.put_row(
                OTS_TABLE,
                Row([("id", doc_id)], cols),
                Condition("EXPECT_NOT_EXIST"),
            )
            return new_version, True
        except OTSServiceError as err:
            if not _is_condition_fail(err):
                raise
        try:
            client.update_row(
                OTS_TABLE,
                Row([("id", doc_id)], {"put": cols}),
                Condition("EXPECT_EXIST", _column_equals(0, True)),
            )
            return new_version, False
        except OTSServiceError as err:
            if not _is_condition_fail(err):
                raise
            raise CasConflict()
    try:
        client.update_row(
            OTS_TABLE,
            Row([("id", doc_id)], {"put": cols}),
            Condition("EXPECT_EXIST", _column_equals(expected, False)),
        )
        return new_version, False
    except OTSServiceError as err:
        if not _is_condition_fail(err):
            raise
        raise CasConflict()


def _write_smoke_document(doc_id, body):
    payload = body.get("payload", body) if isinstance(body, dict) else body
    payload_text = json.dumps(payload, ensure_ascii=False)
    expected = _parse_expected_version(body if isinstance(body, dict) else {})
    client = get_ots_client()
    if expected is False:
        return jsonify({
            "ok": False,
            "error": "bad_expected_version",
            "code": "bad_expected_version",
        }), 400
    if _doc_requires_cas(doc_id):
        if expected is None:
            return _cas_required_response()
        try:
            version, created = _write_cas(client, doc_id, payload_text, expected)
        except CasConflict:
            return _conflict_response()
        return _commit_response(doc_id, version, created)
    if expected is None:
        client.put_row(
            OTS_TABLE,
            Row([("id", doc_id)], [
                ("payload", payload_text),
                ("updated_at", _now_iso()),
                ("phase", "A"),
            ]),
            Condition("IGNORE"),
        )
        return jsonify({
            "ok": True,
            "id": doc_id,
            "otsEndpointType": OTS_ENDPOINT_TYPE,
        }), 201
    try:
        version, created = _write_cas(client, doc_id, payload_text, expected)
    except CasConflict:
        return _conflict_response()
    return _commit_response(doc_id, version, created)


@app.route("/smoke", methods=["POST"])
def smoke_create():
    try:
        body = request.get_json(silent=True) or {}
        doc_id = str(body.get("id") or ("aliyun-smoke-a-" + uuid.uuid4().hex[:12]))
        return _write_smoke_document(doc_id, body)
    except Exception as e:
        return _error_response(e)


@app.route("/smoke/<doc_id>", methods=["GET"])
def smoke_get(doc_id):
    if doc_id == "_selftest":
        return smoke_selftest()
    try:
        client = get_ots_client()
        _, row, _ = client.get_row(OTS_TABLE, [("id", doc_id)], None, None, 1)
        data = _row_to_dict(row)
        if not data or data.get("id") is None:
            return jsonify({
                "ok": False,
                "error": "not_found",
                "id": doc_id,
                "otsEndpointType": OTS_ENDPOINT_TYPE,
            }), 404
        return jsonify({
            "ok": True,
            "data": data,
            "otsEndpointType": OTS_ENDPOINT_TYPE,
        })
    except Exception as e:
        return _error_response(e)


@app.route("/smoke/<doc_id>", methods=["PUT", "PATCH"])
def smoke_update(doc_id):
    try:
        body = request.get_json(silent=True) or {}
        if _doc_requires_cas(doc_id):
            return _write_smoke_document(doc_id, body)
        payload = body.get("payload", body)
        client = get_ots_client()
        client.update_row(
            OTS_TABLE,
            Row([("id", doc_id)], {
                "put": [
                    ("payload", json.dumps(payload, ensure_ascii=False)),
                    ("updated_at", _now_iso()),
                ]
            }),
            Condition("EXPECT_EXIST"),
        )
        return jsonify({
            "ok": True,
            "id": doc_id,
            "otsEndpointType": OTS_ENDPOINT_TYPE,
        })
    except Exception as e:
        return _error_response(e)


@app.route("/smoke/<doc_id>", methods=["DELETE"])
def smoke_delete(doc_id):
    try:
        client = get_ots_client()
        client.delete_row(OTS_TABLE, Row([("id", doc_id)]), Condition("IGNORE"))
        return jsonify({
            "ok": True,
            "deleted": doc_id,
            "otsEndpointType": OTS_ENDPOINT_TYPE,
        })
    except Exception as e:
        return _error_response(e)


if __name__ == "__main__":
    port = int(os.environ.get("FC_CUSTOM_LISTEN_PORT") or os.environ.get("PORT") or "9000")
    app.run(host="0.0.0.0", port=port)
