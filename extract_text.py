# -*- coding: utf-8 -*-
"""从上传的资料文件中提取纯文本（零第三方依赖优先，PDF 用 pypdf）。
用法: python3 extract_text.py <文件路径>
输出: UTF-8 纯文本到 stdout，最多 60000 字符。
"""
import sys, os, re, zipfile, html, subprocess

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass

MAX = 60000


def read_text(p):
    for enc in ('utf-8', 'gb18030', 'latin-1'):
        try:
            with open(p, 'r', encoding=enc) as f:
                return f.read(MAX * 2)
        except Exception:
            continue
    return ''


def from_docx(p):
    with zipfile.ZipFile(p) as z:
        names = [n for n in z.namelist() if n == 'word/document.xml' or n.startswith('word/header') or n.startswith('word/footer')]
        out = []
        for n in ['word/document.xml'] + [x for x in names if x != 'word/document.xml']:
            if n not in z.namelist():
                continue
            xml = z.read(n).decode('utf-8', 'replace')
            xml = re.sub(r'</w:p>', '\n', xml)
            xml = re.sub(r'</w:tr>', '\n', xml)
            xml = re.sub(r'</w:tc>', ' | ', xml)
            xml = re.sub(r'<w:tab[^>]*/>', '\t', xml)
            xml = re.sub(r'<[^>]+>', '', xml)
            out.append(html.unescape(xml))
        return '\n'.join(out)


def from_pdf(p):
    # 1) pypdf（纯 Python，部署时 pip 安装）
    try:
        from pypdf import PdfReader
        r = PdfReader(p)
        return '\n\n'.join((pg.extract_text() or '') for pg in r.pages[:80])
    except Exception:
        pass
    # 2) PyMuPDF
    try:
        import fitz
        d = fitz.open(p)
        return '\n\n'.join(pg.get_text() for pg in list(d)[:80])
    except Exception:
        pass
    # 3) poppler
    try:
        return subprocess.check_output(['pdftotext', '-layout', p, '-'], timeout=60).decode('utf-8', 'replace')
    except Exception:
        pass
    return ''


def clean(t):
    t = t.replace('\x00', '').replace('\r\n', '\n').replace('\r', '\n')
    t = re.sub(r'\n{4,}', '\n\n\n', t)
    t = re.sub(r'[ \t]{3,}', '  ', t)
    return t.strip()[:MAX]


def main():
    if len(sys.argv) < 2:
        print('')
        return
    p = sys.argv[1]
    ext = os.path.splitext(p)[1].lower()
    try:
        if ext == '.docx':
            t = from_docx(p)
        elif ext == '.pdf':
            t = from_pdf(p)
        elif ext in ('.txt', '.md', '.markdown', '.csv', '.json', '.html', '.htm', '.xml', '.yaml', '.yml'):
            t = read_text(p)
            if ext in ('.html', '.htm', '.xml'):
                t = re.sub(r'<(script|style)[\s\S]*?</\1>', ' ', t, flags=re.I)
                t = re.sub(r'<[^>]+>', '\n', t)
                t = html.unescape(t)
        else:
            t = read_text(p)
        print(clean(t))
    except Exception as e:
        sys.stderr.write('extract error: %s\n' % e)
        print('')


if __name__ == '__main__':
    main()
