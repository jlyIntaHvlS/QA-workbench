#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Precompute embeddings for kb.json chunks + library 运行期切片。

Output: .webapp/embeddings.json {model, dim, built_at, hashes:{id:fingerprint}, vectors:{id:[...]}}

关键：向量按 chunk id 复用，但 wiki 页改写后同一 id 的文本会变。用内容指纹
（与真正送进 embedding 接口的文本一致）识别过期向量，只重算变化/新增的 chunk，
既不会拿旧坐标去匹配新文本，也不必每次全量付费重算。
"""
import json
import pathlib
import urllib.request
import time
import hashlib
import re

ROOT = pathlib.Path(r"D:/商保中心知识库/.webapp")
MODEL = "text-embedding-v4"
BATCH = 10

cfg = json.loads((ROOT / "workbench.json").read_text(encoding="utf-8"))
prov = next(m for m in cfg["models"] if m.get("apiKey"))
BASE = prov["baseURL"].rstrip("/")
if BASE.endswith("/chat/completions"):
    BASE = BASE[: -len("/chat/completions")]
URL = BASE + "/embeddings"
KEY = prov["apiKey"]

kb = json.loads((ROOT / "kb.json").read_text(encoding="utf-8"))
chunks = kb["chunks"]
print(f"kb chunks: {len(chunks)}", flush=True)


def emb_text(c):
    return (str(c.get("prefix") or "") + "\n" + str(c.get("text") or ""))[:1000]


def fingerprint(c):
    return hashlib.sha1(emb_text(c).encode("utf-8")).hexdigest()[:16]


# server.js 启动时会把 library/ 上传页动态切成额外检索片段（loadLibrary -> splitChunks）。
# 这些片段不在 kb.json 里，此前没有向量，只能走词法召回，上传资料「语义搜不到」。
# 这里按与 server.js 完全相同的切分规则生成同 id 的 chunk，一并补算向量。
def library_chunks():
    mpath = ROOT / "library" / "manifest.json"
    if not mpath.exists():
        return []
    try:
        manifest = json.loads(mpath.read_text(encoding="utf-8"))
    except Exception as e:
        print("manifest read failed:", e)
        return []
    out = []
    for it in manifest:
        fp = ROOT / "library" / str(it.get("file", ""))
        if not fp.exists():
            continue
        try:
            content = fp.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        title, slug = str(it.get("title") or ""), str(it.get("slug") or "")
        parts = re.split(r"\n(?=##\s)", content)
        made = 0
        for i, t in enumerate(parts):
            t = t.strip()
            if not t:
                continue
            m = re.match(r"^##\s*(.+)", t)
            h = (m.group(1) if m else "") or "概述"
            out.append({"id": f"{slug}#{i + 1}",
                        "prefix": f"{title} › {h}", "text": t})
            made += 1
        if not made:
            out.append({"id": f"{slug}#1", "prefix": title, "text": content})
    return out


_lib = library_chunks()
chunks = chunks + _lib
by_id = {c["id"]: c for c in chunks}
print(f"library runtime chunks: {len(_lib)} | total indexed: {len(chunks)}", flush=True)

out_path = ROOT / "embeddings.json"
vectors, old_hashes = {}, {}
if out_path.exists():
    try:
        old = json.loads(out_path.read_text(encoding="utf-8"))
        if old.get("model") == MODEL:
            vectors = old.get("vectors", {}) or {}
            old_hashes = old.get("hashes", {}) or {}
            print(f"existing vectors: {len(vectors)} | fingerprints: {len(old_hashes)}", flush=True)
    except Exception as e:
        print("old embeddings unreadable:", e)

# 丢弃：已不存在的 chunk（孤儿）、内容已改写但 id 未变的过期向量
_before = len(vectors)
vectors = {k: v for k, v in vectors.items()
           if k in by_id and old_hashes.get(k) == fingerprint(by_id[k])}
print(f"reusable: {len(vectors)} | dropped orphan/stale: {_before - len(vectors)}", flush=True)


def embed_batch(texts):
    body = json.dumps({"model": MODEL, "input": texts}).encode("utf-8")
    req = urllib.request.Request(URL, data=body, method="POST",
                                 headers={"Content-Type": "application/json",
                                          "Authorization": "Bearer " + KEY})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read().decode("utf-8"))
            items = sorted(data["data"], key=lambda x: x["index"])
            return [d["embedding"] for d in items]
        except Exception as e:
            print("retry", attempt, e, flush=True)
            time.sleep(2 + attempt * 3)
    raise RuntimeError("embedding failed")


todo = [c for c in chunks if c["id"] not in vectors]
print(f"to embed: {len(todo)}", flush=True)
t0 = time.time()
for i in range(0, len(todo), BATCH):
    batch = todo[i:i + BATCH]
    embs = embed_batch([emb_text(c) for c in batch])
    for c, e in zip(batch, embs):
        vectors[c["id"]] = [round(x, 4) for x in e]
    done = i + len(batch)
    if done % 100 < BATCH or done == len(todo):
        print(f"{done}/{len(todo)}  {time.time()-t0:.0f}s", flush=True)

hashes = {c["id"]: fingerprint(c) for c in chunks}
out = {"model": MODEL, "dim": len(next(iter(vectors.values()))),
       "built_at": time.strftime("%Y-%m-%d"),
       "hashes": hashes, "vectors": vectors}
out_path.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
print(f"DONE vectors={len(vectors)} size={out_path.stat().st_size/1048576:.1f}MB time={time.time()-t0:.0f}s", flush=True)
