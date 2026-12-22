#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Pack wiki/ markdown pages into wiki.json for the reader app."""
import json
import pathlib
import re

WIKI = pathlib.Path(r"D:/商保中心知识库/wiki")
OUT = pathlib.Path(r"D:/商保中心知识库/.webapp/wiki.json")

def strip_frontmatter(text):
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            return text[end + 4:].lstrip("\n")
    return text

def get_title(text, fallback):
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("# "):
            return line[2:].strip() or fallback
    return fallback

def main():
    pages = []
    for md in sorted(WIKI.rglob("*.md")):
        rel = md.relative_to(WIKI).as_posix()
        if ".llm-wiki" in rel:
            continue
        slug = rel[:-3]  # drop .md
        kind = slug.split("/")[0] if "/" in slug else "root"
        try:
            text = md.read_text(encoding="utf-8")
        except Exception:
            continue
        text = strip_frontmatter(text).strip()
        if not text:
            continue
        # 防复发：Wiki Lint 生成的 Missing Page 占位页不入索引
        if "Created by Wiki Lint as a placeholder" in text[:300]:
            continue
        title = get_title(text, slug.split("/")[-1])
        headings = [l.strip("# ").strip() for l in text.splitlines()
                    if l.strip().startswith("## ")][:20]
        pages.append({"slug": slug, "title": title, "kind": kind,
                      "keywords": headings, "content": text})
    OUT.write_text(json.dumps(pages, ensure_ascii=False), encoding="utf-8")
    print(f"wiki.json: {len(pages)} pages, {OUT.stat().st_size/1024:.0f} KB")

if __name__ == "__main__":
    main()
