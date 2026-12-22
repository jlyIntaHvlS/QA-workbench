# 商保中心工作台 / 智能顾问

单文件 Node.js 服务，零第三方 npm 依赖。一个进程同时提供三件事：

1. **知识库阅读器**（wiki 页浏览 / 全文搜索 / 资料上传）
2. **RAG 智能顾问**（多应用聊天问答，检索增强 + 多模型故障切换链）
3. **资料入库管线**（上传 PDF / Word / TXT / MD → 抽文本 → LLM 生成规范 wiki 页 → 立即并入阅读器与顾问检索）

## 功能特性

- **多服务商模型配置**：每套「接口地址 + API Key + 模型名列表」，列表顺序即故障切换顺序；内置连通性测试与状态展示。
- **聊天应用可独立分享**：每个应用一个链接（`/a/<应用ID>`），对方免登录可用；应用可挂知识库（RAG）或纯对话，各自独立 systemPrompt。
- **RAG 检索**：查询向量化（embeddings）+ 关键词加权混合检索，句级清洗、提示词版本化管理。
- **知识库上传入库**：`extract_text.py` 抽取文本（PDF 用 pypdf/PyMuPDF，DOCX 直接解压 XML，零依赖兜底 TXT/MD/CSV）→ LLM 生成 9 段式规范 wiki 页 → 归档 `library/` → 并进检索。
- **安全**：HMAC token 登录（`/api/login`），知识库接口需鉴权，聊天应用可选公开。

## 目录结构

```
├── server.js               # 全部后端（单文件，无 npm 依赖）
├── index.html              # 前端工作台（单文件，无构建）
├── extract_text.py         # 上传资料抽文本（PDF/DOCX/TXT/MD/CSV）
├── build_wiki.py           # wiki/*.md  → wiki.json（阅读器）
├── build_kb_full.py        # wiki/*.md  → kb.json（检索分块）
├── build_embeddings.py     # kb.json    → embeddings.json（向量索引，增量）
├── install-linux.sh        # Linux 一键安装（便携 Node + systemd 服务）
├── install-win.ps1         # Windows 一键安装
├── Dockerfile              # Docker 部署
└── workbench.example.json  # 配置文件样例（复制为 workbench.json 后填真实值）
```

## 数据管线

知识库内容以 `wiki/*.md`（Markdown 源页）为唯一事实源：

```
wiki/*.md ──build_wiki.py──▶ wiki.json        （阅读器，427 页）
      └───────build_kb_full.py──▶ kb.json     （检索分块，3570 chunks）
                        └─build_embeddings.py─▶ embeddings.json（向量，按 chunk id）
```

改了 wiki 源页后按顺序重建三份索引，重启服务即生效。三份 `*.json` 属于**生成物**，不入版本库（见 .gitignore）。

## 快速开始

### Linux（推荐）

```bash
# 把本目录整体传到服务器后：
sudo bash install-linux.sh
# 默认 PORT=80，systemd 服务名 shangbao，开机自启、崩溃自动拉起
# 健康检查：curl http://127.0.0.1/api/health
```

> CentOS 7（glibc 2.17）注意：官方 Node ≥18 二进制要求 glibc ≥2.28，需改用
> nodejs unofficial-builds 的 `linux-x64-glibc-217` 版（npmmirror 有镜像）。

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File install-win.ps1
```

### Docker

```bash
docker build -t shangbao-workbench .
docker run -d -p 80:80 -v $(pwd)/workbench.json:/app/workbench.json:ro -v $(pwd)/wiki.json:/app/wiki.json:ro -v $(pwd)/kb.json:/app/kb.json:ro -v $(pwd)/embeddings.json:/app/embeddings.json:ro shangbao-workbench
```

## 配置（workbench.json）

复制 `workbench.example.json` 为 `workbench.json` 并填写：

| 字段 | 说明 |
|---|---|
| `auth` | 登录账号（`user` / `pass`）与 HMAC `secret` |
| `models` | 模型服务商数组：`name` / `baseURL` / `apiKey` / `models[]`，顺序 = 故障切换顺序 |
| `apps` | 聊天应用：`name` / `desc` / `kind`（chat / reader）/ `kb`（是否挂知识库）/ `systemPrompt` / `modelChain` |

⚠️ **`workbench.json` 含登录密码与各家 API Key，已在 .gitignore 排除，严禁提交到 GitHub。**
首次启动服务会自动生成默认配置；之后也可在工作台「设置」页里改（保存即热生效）。

## API 一览

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/api/health` | 无 | 健康检查（返回索引规模、模型数） |
| POST | `/api/login` | 无 | 登录，返回 HMAC token |
| GET | `/api/me` | token | 当前会话信息 |
| GET/POST | `/api/config` | token | 读/写配置（服务商、应用） |
| POST | `/api/models/test` | token | 测试服务商连通性 |
| GET | `/api/wiki/folders` `/api/wiki/folder` `/api/wiki/pages` | token | 知识库目录/页面 |
| GET | `/api/wiki/search` | token | 全文搜索 |
| POST | `/api/wiki/upload` | token | 上传资料入库（自动抽文本 + 生成 wiki 页） |
| GET | `/api/audit/summary` / POST `/api/audit/delete` | token | 问答审计与清理 |
| GET | `/api/analysis` | token | 问答分析 |
| GET | `/a/<应用ID>` | 可公开 | 分享的聊天应用页 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `80` | 监听端口 |
| `PYTHON_BIN` | `python3` | 抽文本用的 Python 解释器（建议指向装了 pypdf + PyMuPDF 的 venv） |

## 依赖

- Node.js ≥ 18（用了全局 fetch；无任何 npm 依赖）
- Python ≥ 3.6（可选，装 `pypdf` + `PyMuPDF` 后支持 PDF 上传解析；不装则 TXT/MD/DOCX 仍可用）
