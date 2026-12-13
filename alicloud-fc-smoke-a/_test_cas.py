# -*- coding: utf-8 -*-
"""Forge CAS：Flask + 内存条件写入。

模拟 TableStore 的原子条件更新（检查与写入同一把锁）。
这不是正式云，也不是真机。条件失败不得改走 Condition(IGNORE)。
"""
from __future__ import print_function

import json
import os
import threading

os.environ.setdefault("OTS_ENDPOINT", "https://execsmokea.cn-hangzhou.vpc.tablestore.aliyuncs.com")
os.environ.setdefault("ALIBABA_CLOUD_ACCESS_KEY_ID", "test")
os.environ.setdefault("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "test")
os.environ.setdefault("ALIBABA_CLOUD_SECURITY_TOKEN", "test")

from tablestore import OTSServiceError, Row

import app


class MemOts(object):
    def __init__(self):
        self.rows = {}
        self.writes = []
        self._lock = threading.Lock()

    def _check(self, doc_id, condition):
        exists = doc_id in self.rows
        expect = condition.row_existence_expectation
        if expect == "EXPECT_NOT_EXIST" and exists:
            raise OTSServiceError(409, "OTSConditionCheckFail", "exists", "r1")
        if expect == "EXPECT_EXIST" and not exists:
            raise OTSServiceError(404, "OTSConditionCheckFail", "missing", "r1")
        col = condition.column_condition
        if not col:
            return
        if isinstance(col, dict):
            name = col["column_name"]
            value = col["column_value"]
            pass_missing = bool(col.get("pass_if_missing", True))
        else:
            name = col.column_name
            value = col.column_value
            pass_missing = bool(col.pass_if_missing)
        attrs = dict(self.rows[doc_id]) if exists else {}
        if name not in attrs:
            if pass_missing:
                return
            raise OTSServiceError(409, "OTSConditionCheckFail", "column missing", "r1")
        if attrs[name] != value:
            raise OTSServiceError(409, "OTSConditionCheckFail", "column mismatch", "r1")

    def put_row(self, table, row, condition):
        doc_id = row.primary_key[0][1]
        with self._lock:
            self.writes.append((
                "put",
                doc_id,
                condition.row_existence_expectation,
                bool(condition.column_condition),
            ))
            self._check(doc_id, condition)
            self.rows[doc_id] = list(row.attribute_columns)

    def update_row(self, table, row, condition):
        doc_id = row.primary_key[0][1]
        with self._lock:
            self.writes.append((
                "update",
                doc_id,
                condition.row_existence_expectation,
                bool(condition.column_condition),
            ))
            self._check(doc_id, condition)
            cols = row.attribute_columns
            if isinstance(cols, dict):
                cols = cols.get("put") or []
            prev = dict(self.rows.get(doc_id, []))
            for item in cols:
                prev[item[0]] = item[1]
            self.rows[doc_id] = list(prev.items())

    def get_row(self, table, pk, *args):
        doc_id = pk[0][1]
        with self._lock:
            if doc_id not in self.rows:
                return None, None, None
            return None, Row(list(pk), list(self.rows[doc_id])), None

    def delete_row(self, table, row, condition):
        doc_id = row.primary_key[0][1]
        with self._lock:
            self.rows.pop(doc_id, None)


MEM = MemOts()
app.get_ots_client = lambda: MEM


def env_of(items, tombs=None):
    return {
        "kind": "forge-real-v1",
        "envelopeUpdatedAt": 1,
        "items": items,
        "tombstones": tombs or {},
        "settings": None,
    }


def item(iid, amount, date_key, row_key, mind=False):
    meta_key = "forgeMindMeta" if mind else "forgeBodyMeta"
    amount_key = "minutes" if mind else "amount"
    return {
        "id": iid,
        "updatedAt": 1000,
        meta_key: {"dateKey": date_key, amount_key: str(amount), "rowKey": row_key},
    }


def payload_of(doc_id):
    raw = dict(MEM.rows[doc_id])["payload"]
    return json.loads(raw)


def version_of(doc_id):
    return dict(MEM.rows[doc_id]).get("cas_version")


def post(client, doc_id, payload, expected=None, include_expected=True):
    body = {"id": doc_id, "payload": payload}
    if include_expected:
        body["expectedVersion"] = expected
    return client.post("/smoke", json=body)


def main():
    client = app.app.test_client()
    forge = "aliyun-forge-real-v1-cas-test"
    other = "aliyun-done-v1-cas-test"
    failures = []

    def check(name, cond):
        print(("PASS " if cond else "FAIL ") + name)
        if not cond:
            failures.append(name)

    health = client.get("/health").get_json()
    check("health.forgeCas", health.get("forgeCas") is True)

    a = env_of({"quick": item("quick", 10, "2026-12-13", "凯格尔")})
    b = env_of({"slow": item("slow", 8, "2026-12-13", "慢速凯格尔")})
    c = env_of({"reverse": item("reverse", 2, "2026-12-12", "反向凯格尔")})
    ra = post(client, forge, a, 0)
    rb = post(client, forge, b, 0)
    rc = post(client, forge, c, 0)
    statuses = sorted([ra.status_code, rb.status_code, rc.status_code])
    check("three create: one 201 and two 409", statuses == [201, 409, 409])
    winner = payload_of(forge)
    winner_ids = set(winner["items"])
    check("three create keeps only the winner", len(winner_ids) == 1 and version_of(forge) == 1)
    check(
        "conflict does not fall back to IGNORE",
        not any(w[0] == "put" and w[2] == "IGNORE" and w[1] == forge for w in MEM.writes),
    )
    merged = env_of({
        "quick": item("quick", 10, "2026-12-13", "凯格尔"),
        "slow": item("slow", 8, "2026-12-13", "慢速凯格尔"),
        "reverse": item("reverse", 2, "2026-12-12", "反向凯格尔"),
    })
    retry = post(client, forge, merged, 1)
    stored = payload_of(forge)
    check("retry at version 1 keeps all three", retry.status_code == 200 and set(stored["items"]) == {"quick", "slow", "reverse"})
    check("dateKey is not rewritten", stored["items"]["reverse"]["forgeBodyMeta"]["dateKey"] == "2026-12-12")
    check("amount is not summed", stored["items"]["quick"]["forgeBodyMeta"]["amount"] == "10")
    check("server version is 2", version_of(forge) == 2 and retry.get_json().get("casVersion") == 2)

    stale = env_of({"quick": item("quick", 10, "2026-12-13", "凯格尔")})
    raced = post(client, forge, stale, 1)
    check("stale expected after other commit is 409", raced.status_code == 409)
    check("stale post did not replace the document", set(payload_of(forge)["items"]) == {"quick", "slow", "reverse"})
    check("409 body has no payload", "payload" not in (raced.get_json() or {}))

    bare = post(client, forge, env_of({"x": item("x", 1, "2026-12-13", "凯格尔")}), include_expected=False)
    check("old forge client without expectedVersion is 409", bare.status_code == 409 and bare.get_json().get("code") == "cas_required")
    check("old forge client did not write", "x" not in payload_of(forge)["items"])

    bad = post(client, forge, env_of({}), expected=1.5)
    check("fractional expectedVersion is 400", bad.status_code == 400)
    check("bad version did not bump", version_of(forge) == 2)

    put_old = client.put("/smoke/" + forge, json={"payload": env_of({"gone": item("gone", 1, "2026-12-13", "凯格尔")})})
    check("forge PUT without expectedVersion is 409", put_old.status_code == 409)
    check("forge PUT did not write", "gone" not in payload_of(forge)["items"])

    legacy_id = "aliyun-forge-real-v1-legacy"
    MEM.rows[legacy_id] = [
        ("payload", json.dumps(env_of({"old": item("old", 3, "2026-12-11", "引体向上")}), ensure_ascii=False)),
        ("updated_at", "2026-12-11T00:00:00.000000Z"),
        ("phase", "A"),
    ]
    adopted = post(client, legacy_id, env_of({
        "old": item("old", 3, "2026-12-11", "引体向上"),
        "mind": item("mind", 4, "2026-12-13", "生理叹息", mind=True),
    }), 0)
    check("legacy row expected 0 is adopted once", adopted.status_code == 200 and version_of(legacy_id) == 1)
    second = post(client, legacy_id, env_of({"only": item("only", 9, "2026-12-13", "凯格尔")}), 0)
    check("second expected 0 against adopted row is 409", second.status_code == 409)
    check("second expected 0 did not replace legacy adoption", "mind" in payload_of(legacy_id)["items"] and "only" not in payload_of(legacy_id)["items"])

    high = post(client, legacy_id, env_of({"only": item("only", 9, "2026-12-13", "凯格尔")}), 5)
    check("mismatched expected greater than current is 409", high.status_code == 409 and version_of(legacy_id) == 1)

    tombs = {
        "old": {"id": "old", "deleted": True, "deletedAt": 5000, "updatedAt": 5000, "reason": "delete"}
    }
    deleted = env_of({"mind": item("mind", 4, "2026-12-13", "生理叹息", mind=True)}, tombs)
    del_res = post(client, legacy_id, deleted, 1)
    check("delete commit keeps tombstone", del_res.status_code == 200 and "old" in payload_of(legacy_id)["tombstones"])
    check("delete commit removes the item", "old" not in payload_of(legacy_id)["items"])
    revive = post(client, legacy_id, env_of({
        "old": item("old", 3, "2026-12-11", "引体向上"),
        "mind": item("mind", 4, "2026-12-13", "生理叹息", mind=True),
    }), 1)
    check("stale write cannot cover a committed tombstone", revive.status_code == 409 and "old" in payload_of(legacy_id)["tombstones"])

    again = post(client, legacy_id, deleted, version_of(legacy_id))
    check("repeat upload replaces and does not add a second row", again.status_code == 200 and list(payload_of(legacy_id)["items"]) == ["mind"])
    check("repeat upload keeps amount and dateKey", payload_of(legacy_id)["items"]["mind"]["forgeMindMeta"]["minutes"] == "4" and payload_of(legacy_id)["items"]["mind"]["forgeMindMeta"]["dateKey"] == "2026-12-13")

    other_a = {"items": {"a": 1}}
    other_b = {"items": {"b": 2}}
    oa = post(client, other, other_a, include_expected=False)
    ob = post(client, other, other_b, include_expected=False)
    check("non-forge without expectedVersion still overwrites", oa.status_code == 201 and ob.status_code == 201 and payload_of(other)["items"] == {"b": 2})
    check("non-forge overwrite has no cas_version", version_of(other) is None)

    if failures:
        raise SystemExit("failed: " + ", ".join(failures))
    print("cas ok", len(MEM.writes), "writes")


if __name__ == "__main__":
    main()
