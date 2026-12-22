#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the advisor retrieval index (kb.json) from the FULL wiki/ directory.

This replaces the old phase3-v2-combined.json based index, so the smart
advisor's knowledge always stays in sync with the wiki reader app.

Chunk schema (same as server.js retrieve() expects):
  {id, page, page_kind, section, leaf_heading, prefix, keywords, text}
"""
import json
import pathlib
import re

WIKI = pathlib.Path(r"D:/商保中心知识库/wiki")
OUT = pathlib.Path(r"D:/商保中心知识库/.webapp/kb.json")

MAX_CHARS = 1100   # target chunk size
MIN_CHARS = 40     # drop tiny fragments

# 去重别名页 / 资料缺口桩页：阅读器里仍可查档案，但不进检索索引。
# 这类页只有「请看规范页」「待补全」等指引文字，却带完整产品名，词法分数很高，
# 会挤掉真正含参数的片段，是顾问答「答非所问 / 无参数」的来源之一。
STUB_MARKERS = ("本页为重复/别名页", "⚠️ 数据缺口", "仅在主推表建卡",
                "Created by Wiki Lint as a placeholder")

FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.S)


def parse_frontmatter(text):
    m = FRONTMATTER_RE.match(text)
    meta = {}
    if not m:
        return text, meta
    body = m.group(1)
    for line in body.splitlines():
        km = re.match(r"^(title|type|kind):\s*(.+)$", line.strip())
        if km:
            meta[km.group(1)] = km.group(2).strip().strip("\"'")
            continue
        if line.strip().startswith(("aliases:", "tags:", "keywords:")):
            val = line.split(":", 1)[1]
            items = [x.strip().strip("\"'[]") for x in val.split(",")]
            meta.setdefault("extra_kw", []).extend([i for i in items if i])
    return text[m.end():], meta


def get_title(body, fallback):
    for line in body.splitlines():
        if line.strip().startswith("# "):
            return line.strip()[2:].strip() or fallback
    return fallback


def split_long_paragraph(para):
    """Hard-split an oversized paragraph (e.g. wide tables) at line boundaries,
    repeating the first line (table header) in each part for context."""
    lines = para.split("\n")
    header = lines[0] if lines and lines[0].strip().startswith("|") else ""
    parts, buf, size = [], [], 0
    for ln in lines:
        if size + len(ln) > MAX_CHARS and buf:
            parts.append("\n".join(([header] if header and buf[0] != header else []) + buf))
            buf, size = [], 0
        buf.append(ln)
        size += len(ln) + 1
    if buf:
        parts.append("\n".join(([header] if header and buf[0] != header else []) + buf))
    return parts


def chunk_section(text):
    """Split a section's markdown into <=MAX_CHARS chunks at paragraph bounds."""
    paras = [p for p in text.split("\n\n") if p.strip()]
    chunks, buf, size = [], [], 0
    for p in paras:
        if len(p) > MAX_CHARS * 1.5:
            if buf:
                chunks.append("\n\n".join(buf)); buf, size = [], 0
            chunks.extend(split_long_paragraph(p))
            continue
        if size + len(p) > MAX_CHARS and buf:
            chunks.append("\n\n".join(buf)); buf, size = [], 0
        buf.append(p); size += len(p) + 2
    if buf:
        chunks.append("\n\n".join(buf))
    return [c for c in chunks if len(c.strip()) >= MIN_CHARS]


def main():
    pages, chunks = [], []
    for md in sorted(WIKI.rglob("*.md")):
        rel = md.relative_to(WIKI).as_posix()
        if ".llm-wiki" in rel or rel == "log.md":
            continue
        slug = rel[:-3]
        kind = slug.split("/")[0] if "/" in slug else "root"
        try:
            raw = md.read_text(encoding="utf-8")
        except Exception:
            continue
        body, meta = parse_frontmatter(raw)
        body = body.strip()
        if not body:
            continue
        if any(m in body[:900] for m in STUB_MARKERS):
            print(f"skip stub/alias page: {rel}")
            continue
        title = meta.get("title") or get_title(body, slug.split("/")[-1])
        pages.append({"slug": slug, "title": title, "kind": kind})
        kws = [title] + meta.get("extra_kw", [])
        headings = [l.strip("# ").strip() for l in body.splitlines()
                    if l.strip().startswith("## ")]
        # split into (section, text) pairs
        sections, cur_head, cur = [], "(概述)", []
        for line in body.splitlines():
            if line.strip().startswith("## "):
                sections.append((cur_head, "\n".join(cur)))
                cur_head, cur = line.strip()[3:].strip(), []
            else:
                cur.append(line)
        sections.append((cur_head, "\n".join(cur)))
        n = 0
        for sec, sec_text in sections:
            sec_text = sec_text.strip()
            if not sec_text:
                continue
            for piece in chunk_section(sec_text):
                n += 1
                prefix = f"{title} › {sec}" if sec != "(概述)" else title
                chunks.append({
                    "id": f"{slug}#{n}",
                    "page": slug,
                    "page_kind": kind,
                    "section": sec,
                    "leaf_heading": sec,
                    "prefix": prefix,
                    "keywords": kws + ([sec] if sec != "(概述)" else []),
                    "text": piece,
                })
    out = {
        "project": "商保中心知识库",
        "encoder": {"model": "kw-lexical", "dim": 0, "window": 0},
        "built_at": "2026-10-23",
        "source": "wiki/ full sync",
        "pages": pages,
        "chunks": chunks,
    }
    OUT.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"kb.json written: {len(chunks)} chunks / {len(pages)} pages, "
          f"{OUT.stat().st_size/1024:.0f} KB")
    hit = [c["id"] for c in chunks if "长相安5号" in c["text"] or "长相安5号" in c["prefix"]]
    print(f"chunks mentioning 长相安5号: {len(hit)}")


if __name__ == "__main__":
    main()
