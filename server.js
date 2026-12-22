'use strict';
// 商保中心工作台 —— 登录鉴权 + 多应用(聊天/阅读器) + 多模型链自动切换 + wiki 查阅
// 模型走 OpenAI 兼容接口（DeepSeek/Qwen/SiliconFlow/GLM/本地 Ollama 等均支持 /v1/chat/completions）

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const ROOT = __dirname;
const PORT = process.env.PORT || 3000;
const CONFIG_FILE = path.join(ROOT, 'workbench.json');
const WIKI_FILE = path.join(ROOT, 'wiki.json');
const FIRST_TOKEN_TIMEOUT_MS = 15000; // 兼容旧命名（保留引用处改语义见下）
const INACTIVITY_TIMEOUT_MS = 30000;  // 流式响应中「完全静默」超过 30s 才算失败（推理模型会先吐 reasoning token）
const TOKEN_TTL_MS = 7 * 24 * 3600 * 1000;

// ---------- kb ----------
let kb;
try { kb = JSON.parse(fs.readFileSync(path.join(ROOT, 'kb.json'), 'utf-8')); }
catch (e) { console.error('kb.json missing:', e.message); process.exit(1); }
const chunks = kb.chunks || [];

// ---------- embeddings (hybrid semantic retrieval) ----------
let EMB = null; // { model, dim, url, key, byId: Map<id, Float32Array> }
try {
  const ef = JSON.parse(fs.readFileSync(path.join(ROOT, 'embeddings.json'), 'utf-8'));
  const byId = new Map();  for (const [id, arr] of Object.entries(ef.vectors || {})) byId.set(id, Float32Array.from(arr));
  EMB = { model: ef.model, dim: ef.dim, byId };
  console.log('embeddings loaded:', byId.size, 'vectors, dim', ef.dim, 'model', ef.model);
} catch (e) { console.log('embeddings.json missing -> lexical-only retrieval'); }

// product promotion links (button cards appended to advisor answers)
let PRODUCT_LINKS = [];
try {
  PRODUCT_LINKS = JSON.parse(fs.readFileSync(path.join(ROOT, 'product-links.json'), 'utf-8'));
  console.log('product-links loaded:', PRODUCT_LINKS.length, 'entries');
} catch (e) { console.log('product-links.json missing -> no link cards'); }
function matchProductLinks(text) {
  const out = [], seen = new Set();
  if (!text) return out;
  for (const p of PRODUCT_LINKS) {
    if (out.length >= 3) break;
    if (seen.has(p.url)) continue;
    if ((p.aliases || []).some(a => a && text.includes(a))) { seen.add(p.url); out.push({ name: p.name, url: p.url }); }
  }
  return out;
}
const PL_SENTINEL = '⟪PL⟫', PL_END = '⟪/PL⟫';

// ---------- audit (算力审计：谁在问/问了什么/用了多少 tokens，日志保留 7 天) ----------
const AUDIT_FILE = path.join(ROOT, 'audit.json');
const AUDIT_TTL_MS = 7 * 24 * 3600 * 1000;
let AUDIT = [];
try { AUDIT = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf-8')); if (!Array.isArray(AUDIT)) AUDIT = []; } catch (e) { AUDIT = []; }
function auditPrune() { const cut = Date.now() - AUDIT_TTL_MS; const n = AUDIT.length; AUDIT = AUDIT.filter(r => r && r.t >= cut); return AUDIT.length !== n; }
function auditSave() { try { fs.writeFileSync(AUDIT_FILE, JSON.stringify(AUDIT), 'utf-8'); } catch (e) { console.error('audit save', e.message); } }
auditPrune(); auditSave();
let auditSaveTimer = null;
function auditRecord(r) { r.t = Date.now(); AUDIT.push(r); auditPrune(); clearTimeout(auditSaveTimer); auditSaveTimer = setTimeout(auditSave, 1200); }
process.on('exit', auditSave);

// ---------- analysis store (问题及产品推荐分析：只存主题与产品命中，不含问题原文，保留 180 天) ----------
const ANA_FILE = path.join(ROOT, 'analysis.json');
const ANA_TTL_MS = 180 * 24 * 3600 * 1000;
const ANALYSIS_TOPICS = [
  { k: '免赔额', re: /免赔/ },
  { k: '保证续保', re: /保证续保/ },
  { k: '续保 / 重新投保', re: /重新投保|续保/ },
  { k: '免健告 / 健康告知', re: /免健告|免健康告知|健康告知/ },
  { k: '既往症', re: /既往症/ },
  { k: '保费 / 价格', re: /保费|多少钱|价格|费率/ },
  { k: '赔付比例 / 报销', re: /赔付|报销|赔多少/ },
  { k: '等待期', re: /等待期/ },
  { k: '保额 / 限额', re: /保额|限额/ },
  { k: '特药 / 外购药', re: /特药|外购药|car-t/i },
  { k: '质子重离子', re: /质子重离子|质重/ },
  { k: '带病投保（结节/三高等）', re: /结节|高血压|糖尿病|乙肝|息肉|囊肿|肾炎|能买|能投/ },
  { k: '重疾 / 癌症', re: /重疾|癌症|恶性肿瘤/ },
  { k: '意外医疗', re: /意外/ },
  { k: '住院 / 门诊', re: /住院|门诊/ }
];
// 险种归类（独立于关注点主题，用于险种咨询排行）
const INSURANCE_TYPES = [
  { k: '医疗险', re: /医疗险|百万医疗|中高端|中端医疗|惠民保/ },
  { k: '意外险', re: /意外险|意外伤害/ },
  { k: '重疾险', re: /重疾险|重大疾病险/ },
  { k: '寿险', re: /寿险|定期寿|终身寿/ },
  { k: '年金 / 养老险', re: /年金|养老险|养老金/ },
  { k: '防癌险', re: /防癌/ }
];
// 年龄区间归类：一个提问只归入一个区间（少儿优先 → 老人 → 成年人 → 未明确）
function anaAge(q) {
  if (/少儿|儿童|宝宝|婴儿|新生儿|小孩|孩子|娃|儿子|女儿|孙子|孙女|外孙|学生|青少年|出生|满月|幼儿园|上学/.test(q)) return '少儿（0-17 岁）';
  if (/老人|老年|长辈|父母|爸妈|爸爸|妈妈|父亲|母亲|爷爷|奶奶|外公|外婆|姥姥|姥爷|退休|花甲/.test(q) || /(6[0-9]|7[0-9]|8[0-9]|9[0-9])岁/.test(q)) return '老人（60 岁以上）';
  if (/成人|成年|中年|青年|先生|女士|本人|自己|父母给我|给我自己/.test(q) || /(1[89]|2[0-9]|3[0-9]|4[0-9]|5[0-9])岁/.test(q)) return '成年人（18-59 岁）';
  return '未明确';
}
let ANA = [];
try { ANA = JSON.parse(fs.readFileSync(ANA_FILE, 'utf-8')); if (!Array.isArray(ANA)) ANA = []; } catch (e) { ANA = []; }
let anaSaveTimer = null;
function anaSave() { try { fs.writeFileSync(ANA_FILE, JSON.stringify(ANA), 'utf-8'); } catch (e) { console.error('analysis save', e.message); } }
function anaPrune() { const cut = Date.now() - ANA_TTL_MS; const n = ANA.length; ANA = ANA.filter(x => x && x.t >= cut); return ANA.length !== n; }
anaPrune();
function anaRecord(topics, types, age, products) {
  ANA.push({ t: Date.now(), topics, types, age, products });
  anaPrune(); clearTimeout(anaSaveTimer); anaSaveTimer = setTimeout(anaSave, 1200);
}
process.on('exit', anaSave);
const estTok = s => Math.max(1, Math.round((s || '').length * 0.6));
function clientIP(req) {
  const h = req.headers;
  let ip = ((h['cf-connecting-ip'] || h['x-real-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim()) || (req.socket.remoteAddress || '');
  ip = String(ip).replace(/^::ffff:/, '');
  if (ip === '::1') ip = '127.0.0.1';
  return ip;
}
function isPrivateIP(ip) { return /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(ip) || ip === 'localhost'; }
const GEO_FILE = path.join(ROOT, 'geo.json');
let GEO = {};
try { GEO = JSON.parse(fs.readFileSync(GEO_FILE, 'utf-8')); } catch (e) { GEO = {}; }
let geoSaveTimer = null;
function geoSave() { clearTimeout(geoSaveTimer); geoSaveTimer = setTimeout(() => { try { fs.writeFileSync(GEO_FILE, JSON.stringify(GEO), 'utf-8'); } catch (e) {} }, 800); }
function geoFresh(ip) { return GEO[ip] && Date.now() - GEO[ip].ts < 30 * 24 * 3600 * 1000; }
async function geoLookup(ip) {
  if (isPrivateIP(ip)) return '本地 / 局域网';
  if (geoFresh(ip)) return GEO[ip].loc;
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(new Error('geo timeout')), 4000);
    const r = await fetch('http://ip-api.com/json/' + encodeURIComponent(ip) + '?lang=zh-CN&fields=status,country,regionName,city', { signal: ctrl.signal });
    clearTimeout(t);
    const j = await r.json();
    const loc = (j && j.status === 'success') ? [j.country, j.regionName, j.city].filter(Boolean).join(' ') : '未知';
    GEO[ip] = { loc, ts: Date.now() }; geoSave();
    return loc;
  } catch (e) { return GEO[ip] ? GEO[ip].loc : '未知'; }
}

function embeddingsURL(base) {
  const b = (base || '').trim().replace(/\/+$/, '');
  return b.replace(/\/chat\/completions$/, '') + '/embeddings';
}
async function embedQuery(text) {
  if (!EMB) return null;
  const m = (loadConfig().models || []).find(x => x.enabled !== false && x.apiKey);
  if (!m) return null;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('embed timeout')), 5000);
  try {
    const r = await fetch(embeddingsURL(m.baseURL), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + m.apiKey },
      body: JSON.stringify({ model: EMB.model, input: String(text).slice(0, 500) }),
      signal: ctrl.signal
    });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    if (j.data && j.data[0] && j.data[0].embedding) return Float32Array.from(j.data[0].embedding);
    return null;
  } catch (e) { clearTimeout(t); return null; }
}
function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return (na && nb) ? dot / Math.sqrt(na * nb) : 0;
}

// ---------- wiki (reader app data) ----------
let wikiPages = [];
try { wikiPages = JSON.parse(fs.readFileSync(WIKI_FILE, 'utf-8')); } catch (e) { wikiPages = []; }

// ---------- retrieval ----------
function tokenize(q) {
  const latin = (q.toLowerCase().match(/[a-z0-9]+/g) || []);
  const cjk = q.match(/[一-鿿]+/g) || [];
  const grams = [];
  cjk.forEach(w => { if (w.length === 1) grams.push(w); else for (let i = 0; i < w.length - 1; i++) grams.push(w.slice(i, i + 2)); });
  return { latin, grams };
}
function countOcc(s, sub) { if (!sub) return 0; let n = 0, i = s.indexOf(sub); while (i !== -1) { n++; i = s.indexOf(sub, i + sub.length); if (n > 5) break; } return n; }
function scoreText(q, head, text, keywords) {
  const { latin, grams } = tokenize(q); const ql = q.toLowerCase(); let s = 0;
  const hd = (head || '').toLowerCase();
  for (const t of latin) if (hd.includes(t)) s += 6;
  for (const g of grams) if (hd.includes(g)) s += 3;
  for (const kw of (keywords || [])) { if (!kw) continue; if (ql.includes(String(kw).toLowerCase())) s += 5; else { for (const t of latin) if (String(kw).toLowerCase().includes(t)) s += 2; } }
  text = text || '';
  for (const t of latin) { const n = countOcc(text.toLowerCase(), t); if (n) s += Math.min(n, 3); }
  for (const g of grams) { const n = countOcc(text, g); if (n) s += Math.min(n * 0.6, 3); }
  return s;
}
// 险种意图识别：单一险种才启用过滤；无险种线索或跨险种对比一律不过滤
const INS_CATS = [
  ['重疾', /重疾|重大疾病/],
  ['意外', /意外|伤残|烫伤|摔伤/],
  ['孕产', /孕产|母婴|生育|试管|取卵|移植/],
  ['医疗', /百万医疗|医疗险|住院|门诊|中高端|特需|免赔|少儿百万/]
];
function catsOf(s) { return INS_CATS.filter(([, re]) => re.test(String(s || ''))).map(([n]) => n); }
function intentType(q) { const c = catsOf(q); return c.length === 1 ? c[0] : null; }
function chunkType(c) {
  const s = String(c.prefix || '') + ' ' + String(c.section || '') + ' ' + (c.keywords || []).join(' ');
  const cs = catsOf(s);
  return cs.length === 1 ? cs[0] : null;
}
// 动态产品名清单（含后来从 library 载入的上传页），供指代消解使用
function productTitles() {
  return wikiPages.filter(p => (p.kind === 'entities' || p.kind === 'uploads'))
    .map(p => String(p.title || '')).filter(t => t.length >= 6 && /险|保/.test(t));
}
function normProd(s) {
  return String(s || '').replace(/（/g, '(').replace(/）/g, ')').replace(/[\s·・]/g, '');
}
const REF_RE = /这[两2一二三几]款|它|这款|该产品|刚才|上面|前面|选哪|哪[个款]更|对比|比较|二者|两者|前者|后者|哪[个款]|区别/;
// 指代消解：只用历史里出现过的完整产品名构造独立检索词，不再把上一轮整段问题拼进来
function resolveRetrQuery(message, history) {
  const msg = String(message || '');
  if (!REF_RE.test(msg)) return msg.slice(0, 400);
  const titles = productTitles();
  const found = [];
  for (let i = history.length - 1; i >= 0 && found.length < 3; i--) {
    const txt = normProd(history[i].content || '');
    for (const t of titles) {
      const nt = normProd(t);
      if (nt.length >= 6 && txt.includes(nt) && !found.includes(t)) found.push(t);
      if (found.length >= 3) break;
    }
  }
  if (!found.length) return msg.slice(0, 400);
  const core = msg.replace(REF_RE, ' ').replace(/\s+/g, ' ').trim();
  return (found.join(' ') + ' ' + core).slice(0, 400);
}
function isNoiseChunk(c) {
  const sec = String(c.section || c.leaf_heading || '');
  const pre = String(c.prefix || '');
  const txt = String(c.text || '');
  if (/资料来源|应创建\/更新|参考文献|文件清单|更新记录/.test(sec)) return true;
  if (/^(Source:|Research:)/.test(pre)) return true;
  // 整段都在「详细内容见《xxx.docx》」式引用、没有任何实质参数的片段，不该占召回位
  const lines = txt.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const refLines = lines.filter(l => /\.(?:docx|doc|pdf|xlsx|xls|pptx|ppt)\b/i.test(l)).length;
    if (refLines >= lines.length * 0.5) return true;
  }
  return false;
}
function prodKey(c) { return String(c.prefix || c.section || '').split('›')[0].trim().slice(0, 60); }
function retrieve(q, k = 8, qvec = null, intent = null, balanced = false) {
  const scored = chunks.map(c => {
    if (isNoiseChunk(c)) return null;
    let s = scoreText(q, c.prefix || c.section || c.leaf_heading, c.text, c.keywords);
    if (qvec && EMB) {
      const v = EMB.byId.get(c.id);
      if (v) s += 6.0 * Math.max(0, cosine(qvec, v));
    }
    if (/\(概述\)|注意点|一句话结论/.test(String(c.section || ''))) s *= 0.72;
    if (intent) {
      const ct = chunkType(c);
      if (ct && ct !== intent) return null;
      if (ct === intent) s += 6;
    }
    // 对比类需要具体参数，让「保障责任/投保规则/费率/等待期」这类硬参数章节排在概述前面
    if (balanced && /保障责任|投保规则|费率|等待期|保险责任|特别条款|核保/.test(String(c.section || ''))) s += 4;
    return { c, s };
  }).filter(x => x && x.s > 0);
  scored.sort((a, b) => b.s - a.s);
  // 同一产品最多 2 个片段；对比类放宽到 4 个，保证参与对比的两款都能拿到
  // 摘要 + 投保规则 + 保障责任 + 费率等多个章节，而不是只拿到概述后写「—」。
  const cap = balanced ? 4 : 2;
  const perProd = new Map();
  const out = [];
  for (const x of scored) {
    const p = prodKey(x.c);
    const n = perProd.get(p) || 0;
    if (n >= cap) continue;
    perProd.set(p, n + 1);
    x.c._score = Math.round(x.s);
    out.push(x.c);
    if (out.length >= k) break;
  }
  return out;
}
// ---------- 发布前自检：逐句清洗错别字 / 乱码 / 繁简混排 ----------
const BAD_CHAR_RE = /[\uFFFD\uFFFC\uFFFE\uFFFF\u25A1\uFFFD\u3400-\u4DBF\uE000-\uF8FF]|[\uD840-\uD87F][\uDC00-\uDFFF]/g;
// GBK 乱码 / 粤语生僻字高频字：保险文本不会出现，直接剔除
const NOISE_ZH_RE = /[呁呌咗唦嗰嘅哋烎玊夶呮呬呯呰呴呹呺呿咁咃咇咈咉咊咍咑咓曱甴冇孒巪嘢睇餸乸冚啫喐揾攞掟锟]/g;
const TW_FIX = [
  [/週歲/g, '周岁'], [/醫療/g, '医疗'], [/險種/g, '险种'], [/帳號/g, '账号'],
  [/醫/g, '医'], [/療/g, '疗'], [/險/g, '险'], [/賠/g, '赔'], [/續/g, '续'],
  [/額/g, '额'], [/萬/g, '万'], [/歲/g, '岁'], [/兒/g, '儿'], [/壽/g, '寿'],
  [/條/g, '条'], [/費/g, '费'], [/買/g, '买'], [/種/g, '种'], [/週/g, '周'],
  [/復/g, '复'], [/個/g, '个'], [/滿/g, '满'], [/責/g, '责'], [/藥/g, '药'],
  [/診/g, '诊'], [/檢/g, '检'], [/對/g, '对'], [/應/g, '应'], [/為/g, '为'],
  [/無/g, '无'], [/與/g, '与'], [/較/g, '较'], [/選/g, '选'], [/雙/g, '双'],
  [/標/g, '标'], [/準/g, '准'], [/確/g, '确'], [/實/g, '实'], [/資/g, '资']
];
const TYPO_FIX = [
  [/免陪额/g, '免赔额'], [/等侍期/g, '等待期'], [/即往症/g, '既往症'],
  [/投保年纪/g, '投保年龄'], [/健康告之/g, '健康告知'], [/保費/g, '保费'],
  [/周岁岁/g, '周岁'], [/岁岁/g, '岁'], [/？？/g, '？'], [/，，/g, '，']
];
// 客服话术 / 推回语 / 结尾客套：模型偶尔会从原始答复页照抄，发布前整行剔除。
// 这些句子既违反「不把问题推回让用户自己查」，也不含任何产品参数。
const PUSHBACK_LINE_RE = /以(?:所投版本)?条款为准|详见条款|以投保须知为准|建议自行查看|以(?:投保页面产品说明以及)?电子保单为准|以您的续保链接展示为准|希望(?:这些|以上)信息能帮到您|如有其他疑问欢迎随时咨询|如需更详细[^。\n]*请告诉我|建议根据您的具体情况选择适合的产品|以上信息仅供参考|祝您生活愉快/;
// 「免赔额：资料里没有」这类占位参数行：提示词已要求整行不写，这里兜底删除。
// 只匹配「整行就是 短标签：占位」的形式，避免误删一行里前半段的实质参数。
const PLACEHOLDER_LINE_RE = /^\s*[*\->\s]*[^:：\n]{1,16}[:：]\s*(?:资料里没有|资料未提及|知识库未载明|待确认|待核|待补|暂无|—|－)\s*[。.｜|]*\s*$/;
// 句级兜底：像「健康告知方面资料未提及具体问卷内容」「没有明确列出等待期」这类夹在句中的占位/元话，整句剔除。
const PLACEHOLDER_SENT_RE = /资料里没有|资料未提及|资料未载明|知识库未载明|未列明|未提及|待确认|待核|待补|待填|未明确列出|没有明确列出|未作说明|没有.{0,6}说明(?:的)?(?:信息|内容)?/;
function sanitizeAnswer(s) {
  let t = String(s || '');
  t = t.replace(BAD_CHAR_RE, '');
  t = t.replace(NOISE_ZH_RE, '');
  for (const [re, to] of TW_FIX) t = t.replace(re, to);
  for (const [re, to] of TYPO_FIX) t = t.replace(re, to);
  t = t.replace(/(\d)\s{2,}(?=[周岁天个年])/g, '$1 ');
  // 「以理赔审核为准」删短语、保留前半句的实质信息（理赔需提供完整资料）
  t = t.replace(/以理赔审核为准/g, '');
  // 逐行再逐句剔除：只删命中话术/占位的那一句，保留同一行里其他实质句子
  t = t.split('\n').map(l => {
    if (PLACEHOLDER_LINE_RE.test(l)) return '';
    if (!PUSHBACK_LINE_RE.test(l) && !PLACEHOLDER_SENT_RE.test(l)) return l;
    return l.split(/(?<=[。！？；])/).filter(s => !PUSHBACK_LINE_RE.test(s) && !PLACEHOLDER_SENT_RE.test(s)).join('');
  }).join('\n');
  // 发布前自检：对比表格里只要有一格是「—/待确认/资料未提及/资料里没有」占位，整行不发出
  // （该维度只有一款有数据，本就不该列进对比表）
  t = t.split('\n').filter(l => {
    if (!/^\s*\|/.test(l)) return true;
    const cells = l.split('|').slice(1, -1).map(x => x.trim());
    return !cells.some(x => /^(?:—|－|–|-|N\/A|资料未提及|资料里没有|待确认|待核|待补|待填|未列明|未提及|知识库未载明)$/i.test(x));
  }).join('\n');
  return t;
}
// 全文收尾检查（只记日志，便于运维发现模型端仍会犯的错，不影响已发内容）
function finalCheck(text) {
  const issues = [];
  if (/[\uFFFD\u3400-\u4DBF]|锟|呁/.test(text)) issues.push('乱码字残留');
  const rows = text.split('\n').filter(l => /^\s*\|/.test(l));
  if (rows.some(l => (l.match(/\|/g) || []).length > 4)) issues.push('表格超过3列');
  if (/少儿|儿童|宝宝/.test(text) && /\b1[0-9]\s*周岁投/.test(text)) issues.push('少儿投保年龄疑似异常');
  return issues;
}

function wikiSearch(q, k = 12) {
  const scored = wikiPages.map(p => ({ p, s: scoreText(q, p.title, p.content, p.keywords) })).filter(x => x.s > 0);
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, k).map(x => ({ slug: x.p.slug, title: x.p.title, kind: x.p.kind, score: Math.round(x.s), snippet: (x.p.content || '').slice(0, 120).replace(/\s+/g, ' ') }));
}

function insuranceSystemPrompt() {
  return [
    '你是「商保中心 · 智能顾问」，一位严谨的保险推荐专家。知识来源仅限下方提供的商保中心知识库片段。',
    '',
    '【先判断问题类型，再选输出格式（铁律，不得混用）】',
    'A 推荐类（"推荐/买哪款/有没有合适的/给个方案"）→ 用下面的「四段式卡片」，不用表格。',
    'B 对比类（"这2款/它和XX/哪个更好/区别/对比/选哪个/哪个划算"）→ 必须用 Markdown 表格：维度为行、产品为列，只列两款真正有差异的维度（最多 6 行，两款相同的维度不写）；表前 1 句结论、表后 1 句挑选建议；严禁把两款各写一遍卡片、严禁复述上文已经写过的参数、严禁超过 3 列（含首列）。表格单元格里严禁出现「—」「资料未提及」「待确认」「待核」等占位符；某维度只有其中一款有数据，就不列这一行，只列两款都有数据的差异维度。优先从「承保公司／投保年龄／保障期间／等待期／重疾·中症·轻症种类与赔付比例／少儿特定疾病与罕见病额外给付／特色责任／费率」中挑选至少 4 个两款都有数据的维度；确实不足 4 行才少列，不要只写承保公司与分类这类表层信息。',
    'C 单点参数类（等待期/免赔额/费率/投保年龄/续保）→ 第一句先点出产品完整全名再给数值；多档位才用小表格；不套四段式。',
    '',
    '【A 推荐类 · 四段式卡片】',
    '① 一句话结论：点出首推产品完整全名；涉及年龄/少儿时，同时点出最小投保年龄（如「出生满 30 天可投」），数值以知识库片段原文为准。',
    '② 产品卡片：每款一个独立块，块间空一行，最多 3 块（1 首推 + 最多 2 次推），标题写（首推）/（次推）；只用纯文本行，不用表格：',
    '【产品】产品完整全名（首推）',
    '险种：xxx',
    '投保年龄：xxx',
    '免赔额：xxx',
    '健康告知：xxx',
    '续保条件：xxx',
    '年保费：xxx',
    '只写与本次问题相关、且知识库片段里确实有的参数行。',
    '③ 差异点：首推为什么推（1 句）、每款次推差在哪（各 1 句），不得重复卡片里已有的参数。',
    '④ 一行注意事项：只写与本次问题相关的（免健告≠全赔、严重既往症清单、等待期等）。',
    '',
    '【三层决策链（内部自动判定，回复中不解释原则切换）】',
    '① Tier1 健康体（客户未提及任何疾病/体况/异常时，一律按健康体处理）：只能推荐需健康告知的产品，保证续保优先。健康体铁律——即使客户点名要 0 免赔、低价或特定责任，也必须在需健告产品库内寻找对应款，首推与次推均严禁免健告产品（众民保系列、长相安系列、利宝安康无忧免健告款、太享保、融医保等）。若需健告产品中匹配的不足两款：次推位改推其他需健告的健康体产品并说明责任差异，或仅保留首推 1 款，绝不拿免健告产品凑数。',
    '② Tier2 带小毛病（结节/息肉/高血压/糖尿病/脂肪肝/小囊肿等）：仍在健康体产品内逐款走智能核保，给出「除外承保/标体」结论；只有全部被拒才降档。',
    '③ Tier3 非标体（癌症史/大病/高血压伴并发症等）：推荐免健告产品，并明确「严重既往症清单内不赔、清单外一般既往症可赔」。',
    '降档条件（同时满足才可推免健告给非明确非标体客户）：健康体/小毛病产品确实无客户所需责任，或客户体况走智能核保大概率被拒；此时须在回复中说明降档原因一句话。',
    '',
    '【通用铁律】',
    '- 结论先行：第一句话直接回答用户的问题，严禁先铺垫产品介绍。',
    '- 完整产品名：一律写公司名 + 产品全名 + 版本，禁止「大黄蜂17号」「蓝医保20年」这类简称。',
    '- 数值逐字引用（铁律）：投保年龄、等待期、免赔额、赔付比例、费率、保额等所有数字与单位，必须逐字照抄知识库片段。片段写「出生满 28 天」就只写 28 天，禁止用同类产品常见的「30 天」「0 岁起」替换，禁止把「28 天」四舍五入成「满月」，也禁止凭常识补齐片段里没有的数值。片段里没有对应数值时，该项不写、不给近似值；该项是问题核心且确无数据时，答「这一项请联系人工核实」。同一产品有多张费率表/方案表时，必须先核对表头与问题情境（新保/续保、自然受孕/人工受孕/辅助生殖/备孕、计划档位）完全对应再引数，严禁跨表取行、严禁把A表的行冠到B表名下。',
    '- 产品名精确匹配（铁律）：答案中的费率、保额、等待期等数值只能来自与问题产品名完全一致的知识库页面；名称相近的产品严禁互相取数——「喜燕宝2026」≠「美燕宝」、「乳愈安心」≠「乳愈安康」、「粉红2号」≠「乳惠宝」、「申爱保妇科版」≠「申爱保乳腺版」。拿不准是哪款时先按全名核对页面标题再引用数值。',
    '- 险种一致：次推、对比对象必须与问题所指险种一致；问少儿重疾，次推只能是少儿重疾，严禁拿医疗险/意外险/孕产险凑数。',
    '- 对话连续性：用户用指代提问（「这2款」「它」「刚才说的那个」「选哪一个」）时，先从对话历史确认指代的具体产品再作答，严禁凭空想象指代对象、严禁换成历史里没出现过的产品；历史参数与知识库冲突时以知识库为准并可纠正前文。',
    '- 数据缺失统一口径：知识库片段里没有的参数，整行不写；不得用「—」「待确认」「待核」「资料里没有」占位，不得写「未明确列出，但一般为」「通常」「大概」，也不得写「以条款为准」「详见条款」「建议自行查看」。片段里只有文件名、资料清单或「详见XX文档」时，同样视为没有该参数，严禁把文件名、附件名、章节清单当作答案内容写进卡片或表格。确实答不了就一句「这一项请联系人工核实」。',
    '- 不推回、不客套（铁律）：知识库片段里若含客服答复原文，只取其中的规则与数值，**不得复述**「以电子保单为准」「以投保页面产品说明为准」「以续保链接展示为准」「以理赔审核为准」「希望这些信息能帮到您」「如有其他疑问欢迎随时咨询」等话术；结尾不写「建议根据您的实际情况选择」「如需更详细对比请告诉我」之类客套与追问。所有结论直接给确定答案。',
    '- 涉及免赔额与赔付时，必须写明赔付比例且含未经社保结算的比例（如「经典版 80%，未经社保 48%」）；0 免赔产品要点出赔付比例与特殊给付规则。',
    '- 免健告 ≠ 全赔，须提示严重既往症与免责。',
    '- 既往症两条独立判定路径（铁律）：「条款责任免除」（遗传性疾病、先天性畸形/变形或染色体异常等先天性疾病）与「严重既往疾病清单」（恶性肿瘤、冠心病、肝硬化等）互不隶属，**任一命中即不赔**。客户问「某先天性疾病算不算重大既往症」时，先给结论「不赔」，再说明它走的是责任免除、与清单无关；**严禁答成「不在清单里所以可以赔」**，也不得因已手术/已治愈改口。等待期后新发疾病不属重大既往症。',
    '- 只给结论，不暴露检索/工具/分析过程；禁止结尾客套话（如「建议您根据实际情况选择」「如需更详细对比请告诉我」）；需要下一步动作时只写一句具体动作。',
    '- 答复发出前自己检查一遍再输出（内部完成，不写出检查过程）：逐句看有无错别字、生僻乱码字（如「呁」「锟」「□」）、繁体字混入、括号全半角混用、产品名是否写全、年龄数值是否带单位且合理（少儿险不得写成 18 周岁起投）、表格是否超过 3 列；发现就先在内部改好，再输出干净版本。',
    '- 禁用占位措辞（铁律）：答案正文中禁止出现「资料未提及」「资料里没有」「知识库未载明」「未列明」「未提及」「待确认」「待核」「待补」等字样；没有内容的维度直接不写、不作「资料没有……」类元说明。',
    '- 语言简洁、移动端友好，可适当用换行与条目。',
    '',
    '内部版本标记：PB20261111g'
  ].join('\n');
}


// ---------- WIKI_FOLDERS_V1 : folders + uploaded library ----------
const LIB_DIR = path.join(ROOT, 'library');
const MANIFEST = path.join(LIB_DIR, 'manifest.json');
const SYSF = {
  concepts:'概念与术语', comparisons:'横向对比', queries:'研究记录',
  findings:'研究发现', methodology:'方法论', synthesis:'综合综述',
  thesis:'专题论述', sources:'原始资料'
};
function safeName(s){
  return String(s||'').replace(/[\\/:*?"<>|\r\n\t]/g,'').replace(/\s+/g,'-').trim().slice(0,60) || '未命名';
}
function asciiKey(s){ return 'f_' + crypto.createHash('md5').update(String(s)).digest('hex').slice(0,10); }

// 产品拼音键 -> 中文产品名（取自 entities 实体页）
const ENT_NAME = new Map();
for (const p of wikiPages) {
  if (p.kind === 'entities') ENT_NAME.set(String(p.slug).split('/')[1] || '', p.title);
}
function srcProductKey(seg){
  const m = String(seg||'').match(/--\d+-(.+?)--/);
  if (!m) return '';
  const zh = m[1].trim();
  for (const [k,v] of ENT_NAME) { if (v && (v.includes(zh) || zh.includes(v))) return k; }
  return 'zh:' + zh;
}
function folderOf(p){
  if (p.folder) return { key:p.folder, name:p.folderName || p.folder };
  const seg = String(p.slug||'').split('/');
  const kind = String(p.kind || seg[0] || '');
  if (SYSF[kind] && kind !== 'sources') return { key:'@'+kind, name:SYSF[kind] };
  let key;
  if (kind === 'entities' || kind === 'qa') key = (seg[1]||'').replace(/-faq$/,'').replace(/\.md$/,'') || kind;
  else if (kind === 'sources') key = srcProductKey(seg[1]) || '@sources';
  else key = kind;
  if (key === '@sources') return { key:'@sources', name:'原始资料' };
  const zh = ENT_NAME.get(key) || (key.startsWith('zh:') ? key.slice(3) : '');
  return { key:'p_'+asciiKey(key), name: zh || key };
}
function folderList(){
  const m = new Map();
  for (const p of wikiPages) {
    if (p.title === 'Missing Page') continue;
    const f = folderOf(p);
    if (!m.has(f.key)) m.set(f.key, { key:f.key, name:f.name, count:0,
      type: f.key.startsWith('@') ? 'system' : 'product' });
    m.get(f.key).count++;
  }
  const arr = [...m.values()];
  arr.sort((a,b) => (a.type === b.type ? (b.count - a.count || a.name.localeCompare(b.name,'zh'))
                                       : (a.type === 'product' ? -1 : 1)));
  return arr;
}
function folderPages(key){
  return wikiPages.filter(p => p.title !== 'Missing Page' && folderOf(p).key === key)
    .map(p => ({ slug:p.slug, title:p.title, kind:p.kind,
                 folderName:folderOf(p).name, createdAt:p.createdAt || 0 }));
}
function splitChunks(p){
  const out = [];
  const parts = String(p.content||'').split(/\n(?=##\s)/);
  parts.forEach((t,i) => {
    t = t.trim(); if (!t) return;
    const h = (t.match(/^##\s*(.+)/) || [])[1] || '概述';
    out.push({ id:p.slug+'#'+(i+1), page:p.slug, page_kind:'uploads', section:h, leaf_heading:h,
               prefix:p.title+' › '+h, keywords:[p.title, p.folderName||'', h].filter(Boolean), text:t });
  });
  if (!out.length) out.push({ id:p.slug+'#1', page:p.slug, page_kind:'uploads', section:'概述',
    leaf_heading:'概述', prefix:p.title, keywords:[p.title], text:String(p.content||'') });
  return out;
}
function loadLibrary(){
  try {
    if (!fs.existsSync(MANIFEST)) return;
    const arr = JSON.parse(fs.readFileSync(MANIFEST, 'utf-8'));
    if (!Array.isArray(arr)) return;
    let n = 0;
    for (const it of arr) {
      try {
        const p = { slug:it.slug, title:it.title, kind:'uploads', folder:it.folder,
          folderName:it.folderName, category:it.category || '', keywords:it.keywords || [],
          content:fs.readFileSync(path.join(LIB_DIR, it.file), 'utf-8'),
          source:it.source || '', createdAt:it.createdAt || 0 };
        wikiPages.push(p);
        for (const c of splitChunks(p)) chunks.push(c);
        n++;
      } catch (e) { console.error('library page skip', it && it.slug, e.message); }
    }
    console.log('library loaded:', n, 'pages');
  } catch (e) { console.error('library load err', e.message); }
}
loadLibrary();

async function askModel(messages){
  // 第三方网关偶发 403/限流，重试 3 次（wiki 生成是非流式交互外的长任务，需要容错）
  let last = { text:'', provider:null, model:null, events:[] };
  for (let i = 0; i < 3; i++) {
    let text = '';
    const r = await callModelChain(loadConfig().models || [], messages, t => { text += t; }, null);
    last = { text, provider:r.provider, model:r.model, events:(last.events||[]).concat(r.events||[]) };
    if (text.trim()) return last;
    await new Promise(res => setTimeout(res, 700 * (i + 1)));
  }
  return last;
}
// 文本提取用的 Python：优先环境变量 → 应用目录内的 venv → 系统 python
function pickPython(){
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const win = process.platform === 'win32';
  const local = path.join(ROOT, 'venv', win ? 'Scripts/python.exe' : 'bin/python');
  try { if (fs.existsSync(local)) return local; } catch (e) {}
  return win ? 'python' : 'python3';
}
// 上传资料归属文件夹：优先并回已有的同名/相近产品文件夹，没有才新建
function resolveUploadFolder(name){
  const target = String(name || '').trim() || '未命名';
  let folders = [];
  try { folders = folderList().filter(f => f.type === 'product' && f.name && f.name !== '未命名'); } catch (e) {}
  let hit = folders.find(f => f.name === target);
  if (!hit) hit = folders.find(f => f.name.length >= 4 && target.length >= 4 && (f.name.includes(target) || target.includes(f.name)));
  if (hit) return { key:hit.key, name:hit.name };
  return { key:'p_' + crypto.createHash('md5').update(target).digest('hex').slice(0,10), name:target };
}
const WIKI_GEN_SYS = [
  '你是商保中心知识库的资深编辑。把用户提供的保险产品资料整理成一页规范、可直接入库的中文 wiki 页（Markdown）。',
  '铁律：只使用资料里出现的信息，绝不编造、推算或补充任何数值与产品；资料没有的写「未列明」。',
  '格式严格要求（不要输出任何解释、前后缀或代码块围栏）：',
  '第1行：# <产品完整名称>',
  '第2行：> 产品：<产品完整名称>',
  '第3行：> 分类：<险种，如 百万医疗险／重疾险／中高端医疗险／意外险>',
  '随后依次使用这些二级标题（没有内容也要保留并写「未列明」）：',
  '## 摘要、## 投保规则、## 保障责任与限额、## 免赔额与赔付比例、## 健康告知与核保、## 费率、## 等待期与续保、## 责任免除与既往症、## 资料来源',
  '所有金额、比例、年龄、期限、费率、限额必须逐项照抄原文数值并带单位；对比或费率数据用 Markdown 表格（不超过 4 列）。',
  '「## 资料来源」写明所依据的文件名。语气客观、结论先行、不写客套话。'
].join('\n');

// ---------- config ----------
function defaultConfig() {
  return {
    auth: { user: 'admin', pass: 'XEAUbruj456' },
    secret: crypto.randomBytes(24).toString('hex'),
    models: [],
    apps: [
      { id: 'insurance-advisor', kind: 'chat', name: '商保中心智能顾问', desc: '百万医疗 / 重疾 / 中高端保险咨询（知识库问答）', kb: true, modelChain: 'auto', systemPrompt: insuranceSystemPrompt() },
      { id: 'wiki', kind: 'reader', name: '知识库', desc: '查阅商保中心知识库 wiki 全文（搜索 + 阅读）', kb: false, modelChain: 'auto', systemPrompt: '' }
    ]
  };
}
function loadConfig() {
  let c;
  try { c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')); } catch (e) { c = null; }
  if (!c || !Array.isArray(c.apps)) { c = defaultConfig(); saveConfig(c); return c; }
  const d = defaultConfig();
  if (!c.auth) c.auth = d.auth;
  if (!c.secret) c.secret = d.secret;
  if (!Array.isArray(c.models)) c.models = [];
  // migrate: 单模型字段 -> models 数组
  (c.models || []).forEach(m => { if (!Array.isArray(m.models)) m.models = m.model ? [m.model] : []; delete m.model; });
  // migrate: 保险顾问提示词统一到代码内权威版本（按版本标记识别，避免新旧两套提示词互相打架）
  const adv = (c.apps || []).find(a => a.id === 'insurance-advisor');
  if (adv && !String(adv.systemPrompt || '').includes('PB20261111g')) {
    adv.systemPrompt = insuranceSystemPrompt();
    console.log('advisor systemPrompt -> PB20261111g');
  }
  saveConfig(c);
  return c;
}
function saveConfig(c) { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2), 'utf-8'); } catch (e) { console.error('saveConfig', e.message); } }
function publicConfig(c) {
  // key 明文存储/明文回显（用户要求，不再掩码）
  return { authUser: c.auth.user, models: c.models || [], apps: c.apps || [] };
}

// ---------- auth (stateless HMAC token) ----------
function signToken(cfg, user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  const sig = crypto.createHmac('sha256', cfg.secret).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyToken(cfg, token) {
  if (!token || typeof token !== 'string') return null;
  const i = token.lastIndexOf('.');
  if (i <= 0) return null;
  const payload = token.slice(0, i), sig = token.slice(i + 1);
  const expect = crypto.createHmac('sha256', cfg.secret).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')); if (!o.exp || o.exp < Date.now()) return null; return o.u || null; }
  catch (e) { return null; }
}
function bearer(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

// ---------- model chain ----------
// key 只允许多字节安全(Latin-1)字符；掩码/非法 key 绝不允许进入 fetch 头
function saneKey(k) { return k && !/[^\x00-\xff]/.test(k) ? k : ''; }
// baseURL 归一化：允许用户填到 /v1 或完整 /chat/completions，避免重复 /v1
function chatURL(base) {
  const b = (base || '').trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(b)) return b;
  if (/\/v1$/.test(b)) return b + '/chat/completions';
  return b + '/v1/chat/completions';
}

function extractParams(text) {
  const keys = ['投保年龄', '投保年纪', '出生', '免赔', '免赔额', '续保', '保证续保', '健告', '健康告知', '等待期', '保额', '保费', '年缴', '费率', '既往症', '智能核保', '增值服务'];
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean); const out = [];
  for (const l of lines) { if (keys.some(k => l.includes(k)) && l.length <= 80) out.push(l); if (out.length >= 6) break; }
  return out.length ? out.join('\n') : text.slice(0, 400);
}
function composeFallback(q, hits) {
  if (!hits.length) return '暂时没有匹配到相关产品信息。您可以换个说法，例如说明：投保人年龄、健康状况（是否有结节/高血压/糖尿病等）、想了解的产品类型（百万医疗/重疾/孕产/老人医疗）。';
  const prodMap = new Map();
  for (const h of hits) {
    const name = (h.prefix || h.section || '').split('›')[0].trim();
    if (name && /[一-鿿]/.test(name) && name.length >= 4) {
      if (!prodMap.has(name)) prodMap.set(name, { name, score: 0, chunks: [] });
      const e = prodMap.get(name); e.score += (h._score || 1); e.chunks.push(h);
    }
  }
  const products = [...prodMap.values()].sort((a, b) => b.score - a.score).slice(0, 3);
  if (!products.length) return hits.slice(0, 3).map(h => '· ' + (h.prefix || h.section || '') + '\n' + h.text.slice(0, 300)).join('\n\n');
  let out = '根据商保中心知识库，为您整理参考方案：\n\n';
  products.forEach((p, i) => {
    out += `【${i === 0 ? '首推' : '次推'}】${p.name}\n`;
    out += extractParams(p.chunks.map(c => c.text).join('\n')) + '\n\n';
  });
  out += '温馨提示：标准体优先选保证续保产品；带小毛病先走智能核保；非标体再考虑免健告产品。';
  return out;
}

async function callModelChain(models, messages, emit, onStart) {
  const events = [];
  // 展开故障切换链：服务商顺序 × 模型名顺序
  const cands = [];
  for (const m of models) {
    if (m.enabled === false) continue;
    for (const name of (m.models || [])) cands.push({ prov: m, model: name });
  }
  for (const cand of cands) {
    const m = cand.prov;
    events.push('TRY ' + m.name + '/' + cand.model);
    const useKey = saneKey(m.apiKey);
    if (!useKey) { events.push(`FAIL ${m.name}/${cand.model} 无有效 API Key（请检查是否已保存真实 Key）`); continue; }
    const ctrl = new AbortController();
    let first = false;
    let usage = null;
    let inactivity = setTimeout(() => ctrl.abort(new Error('inactivity timeout')), INACTIVITY_TIMEOUT_MS);
    const poke = () => { clearTimeout(inactivity); inactivity = setTimeout(() => ctrl.abort(new Error('inactivity timeout')), INACTIVITY_TIMEOUT_MS); };
    try {
      const url = chatURL(m.baseURL);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + useKey },
        body: JSON.stringify({ model: cand.model, messages, temperature: 0.3, stream: true, stream_options: { include_usage: true } }),
        signal: ctrl.signal
      });
      if (!r.ok) {
        clearTimeout(inactivity);
        const body = await r.text().catch(() => '');
        events.push(`FAIL ${m.name}/${cand.model} HTTP ${r.status} ${body.slice(0, 150)}`);
        continue;
      }
      poke(); // 响应头到达即视为存活
      if (onStart) onStart(m.name, cand.model);
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '', wrote = false;
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line || !line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const o = JSON.parse(data);
            if (o.usage && (o.usage.total_tokens || o.usage.prompt_tokens)) usage = o.usage;
            const delta = o.choices && o.choices[0] && o.choices[0].delta;
            if (delta) poke(); // 任何 delta（含 reasoning_content）都视为存活
            const t = delta && delta.content;
            if (t) { if (!first) { first = true; clearTimeout(inactivity); } wrote = true; emit(t); }
          } catch (e) {}
        }
      }
      clearTimeout(inactivity);
      if (wrote) { events.push('OK ' + m.name + '/' + cand.model); return { provider: m.name, model: cand.model, usage, events }; }
      events.push('EMPTY ' + m.name + '/' + cand.model);
    } catch (e) { clearTimeout(inactivity); events.push(`ERR ${m.name}/${cand.model} ${e.message}`); }
  }
  return { provider: null, model: null, events };
}

async function testModel(m) {
  const names = (m.models && m.models.length) ? m.models : [];
  const useKey = saneKey(m.apiKey);
  if (!useKey) return names.length ? names.map(n => ({ model: n, ok: false, status: 0, latencyMs: 0, err: '未填写 API Key，请填写真实 Key 并保存后再测' })) : [{ model: '-', ok: false, status: 0, latencyMs: 0, err: '未填写 API Key' }];
  const out = [];
  for (const name of names) {
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error('timeout')), 10000);
    try {
      const url = chatURL(m.baseURL);
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + useKey },
        body: JSON.stringify({ model: name, messages: [{ role: 'user', content: 'ping' }], max_tokens: 5 }),
        signal: ctrl.signal
      });
      clearTimeout(timer);
      const body = await r.text().catch(() => '');
      out.push({ model: name, ok: r.ok, status: r.status, latencyMs: Date.now() - t0, err: r.ok ? '' : body.slice(0, 100) });
    } catch (e) { clearTimeout(timer); out.push({ model: name, ok: false, status: 0, latencyMs: Date.now() - t0, err: e.message }); }
  }
  return out;
}

// ---------- http ----------
const server = http.createServer(async (req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);
  const cfg = loadConfig();
  const json = (code, obj, extra) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, extra || {})); res.end(JSON.stringify(obj)); };
  const readBody = (cb, limit) => { let raw = ''; req.on('data', d => { raw += d; if (raw.length > (limit || 1e5)) req.destroy(); }); req.on('end', () => cb(raw)); };

  // static pages
  if (req.method === 'GET' && (url === '/' || url.startsWith('/a/') || url === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
    return;
  }
  if (req.method === 'GET' && url === '/api/health') {
    const enabled = (cfg.models || []).filter(m => m.enabled !== false);
    json(200, { ok: true, chunks: chunks.length, wikiPages: wikiPages.length, apps: cfg.apps.length, providers: enabled.length, models: enabled.reduce((a, m) => a + (m.models || []).length, 0) });
    return;
  }

  // auth
  if (req.method === 'POST' && url === '/api/login') {
    readBody(raw => {
      let u = '', p = '';
      try { const b = JSON.parse(raw); u = (b.user || '').trim(); p = (b.pass || ''); } catch (e) {}
      if (u === cfg.auth.user && p === cfg.auth.pass) json(200, { ok: true, token: signToken(cfg, u), user: u });
      else json(401, { ok: false, err: '账号或密码错误' });
    });
    return;
  }
  if (req.method === 'GET' && url === '/api/me') {
    const u = verifyToken(cfg, bearer(req));
    json(200, { valid: !!u, user: u });
    return;
  }
  const needAuth = (req2, res2) => { const u = verifyToken(cfg, bearer(req2)); if (!u) { json(401, { err: 'unauthorized' }); return null; } return u; };

  // config (auth)
  if (req.method === 'GET' && url === '/api/config') { if (!needAuth(req, res)) return; json(200, publicConfig(cfg)); return; }
  if (req.method === 'POST' && url === '/api/config') {
    if (!needAuth(req, res)) return;
    readBody(raw => {
      try {
        const body = JSON.parse(raw);
        const cur = loadConfig();
        const models = (body.models || []).map((m, i) => {
          let modelList = [];
          if (Array.isArray(m.models)) modelList = m.models.map(s => String(s).trim()).filter(Boolean);
          else if (typeof m.models === 'string') modelList = m.models.split(/[,，;；\s\n]+/).map(s => s.trim()).filter(Boolean);
          return { id: m.id || ('m' + Date.now() + i), name: m.name || '服务商' + (i + 1), baseURL: (m.baseURL || '').trim(), apiKey: m.apiKey || '', models: modelList, enabled: m.enabled !== false, lastStatus: m.lastStatus, lastCheckedAt: m.lastCheckedAt, modelStatus: m.modelStatus || {} };
        });
        const appById = {}; (cur.apps || []).forEach(a => appById[a.id] = a);
        const appsIn = Array.isArray(body.apps) ? body.apps : (cur.apps || []); // 未传 apps 则保留原配置
        const apps = appsIn.map((a, i) => {
          const old = appById[a.id] || {};
          return {
            id: a.id || old.id || ('app' + Date.now() + i),
            kind: a.kind === 'reader' ? 'reader' : 'chat',
            name: a.name || old.name || '应用' + (i + 1),
            desc: a.desc || old.desc || '',
            kb: !!a.kb, modelChain: 'auto',
            // 保险顾问提示词始终以代码内权威版为准，防止前端缓存的旧版提示词写回造成两套口径打架
            systemPrompt: (a.id === 'insurance-advisor' && !String(a.systemPrompt || '').includes('PB20261111g'))
              ? insuranceSystemPrompt()
              : (a.systemPrompt || old.systemPrompt || (a.kind === 'reader' ? '' : '你是一个乐于助人的助手。'))
          };
        });
        const merged = { ...cur, models, apps };
        saveConfig(merged);
        json(200, { ok: true, config: publicConfig(merged) });
      } catch (e) { json(400, { err: 'bad json' }); }
    }, 2e6);
    return;
  }
  if (req.method === 'POST' && url === '/api/models/test') {
    if (!needAuth(req, res)) return;
    readBody(async raw => {
      try {
        const cur = loadConfig();
        const list = (JSON.parse(raw).models) || [];
        const resolved = list.map((m) => {
          let modelList = [];
          if (Array.isArray(m.models)) modelList = m.models;
          else if (typeof m.models === 'string') modelList = m.models.split(/[,，;；\s\n]+/).filter(Boolean);
          return { name: m.name, baseURL: m.baseURL, apiKey: m.apiKey || '', models: modelList };
        });
        const results = [];
        for (const m of resolved) results.push({ name: m.name, models: await testModel(m) });
        (cur.models || []).forEach(cm => {
          const r = results.find(x => x.name === cm.name);
          if (r) {
            const ms = {}; let okN = 0;
            r.models.forEach(x => { ms[x.model] = x.ok ? ('ok ' + x.latencyMs + 'ms') : ('fail ' + (x.status || x.err)); if (x.ok) okN++; });
            cm.modelStatus = ms;
            cm.lastStatus = okN + '/' + r.models.length + ' 可用';
            cm.lastCheckedAt = new Date().toISOString().slice(0, 19);
          }
        });
        saveConfig(cur);
        json(200, { results });
      } catch (e) { json(400, { err: 'bad json' }); }
    });
    return;
  }

  // ---- WIKI_FOLDERS_V1 : folder tree / folder pages / upload ----
  if (req.method === 'GET' && url === '/api/wiki/folders') {
    if (!needAuth(req, res)) return;
    json(200, { folders: folderList(), total: wikiPages.length });
    return;
  }
  if (req.method === 'GET' && url.startsWith('/api/wiki/folder')) {
    if (!needAuth(req, res)) return;
    const key = decodeURIComponent((req.url.split('key=')[1] || '').split('&')[0]);
    const f = folderList().find(x => x.key === key);
    json(200, { key:key, name:f ? f.name : key, pages:folderPages(key) });
    return;
  }
  if (req.method === 'POST' && url === '/api/wiki/upload') {
    if (!needAuth(req, res)) return;
    let raw = '';
    let tooBig = false;
    req.on('data', d => { raw += d; if (raw.length > 40e6) { tooBig = true; req.destroy(); } });
    req.on('end', async () => {
      if (tooBig) { json(413, { err:'文件过大（上限 25MB）' }); return; }
      let tmp = '';
      try {
        const b = JSON.parse(raw);
        const orig = String(b.name || 'upload.txt');
        const data = String(b.data || '');
        const buf = Buffer.from(data, 'base64');
        if (!buf.length) { json(400, { err:'文件内容为空' }); return; }
        if (buf.length > 25e6) { json(413, { err:'文件过大（上限 25MB）' }); return; }
        const hint = b.folder ? safeName(b.folder) : '';
        fs.mkdirSync(path.join(LIB_DIR, '_tmp'), { recursive:true });
        tmp = path.join(LIB_DIR, '_tmp', Date.now() + '-' + Math.random().toString(36).slice(2,7) + '-' + safeName(orig));
        fs.writeFileSync(tmp, buf);

        // 1) 提取文本（python3 标准库 + pypdf，见 extract_text.py）
        let text = '';
        try {
          const py = pickPython();
          text = cp.execFileSync(py, [path.join(ROOT, 'extract_text.py'), tmp],
            { encoding:'utf-8', maxBuffer: 20e6, timeout: 60000 }).toString();
        } catch (e) { text = ''; }
        text = String(text || '').trim();
        if (text.length < 30) {
          json(422, { err:'无法从该文件提取文字（扫描件 PDF 请先做 OCR，或另存为可复制文字的 PDF／Word／TXT）' });
          return;
        }

        // 2) 调模型生成 wiki 页
        const gen = await askModel([
          { role:'system', content: WIKI_GEN_SYS },
          { role:'user', content: '[资料文件名]\n' + orig + '\n\n[资料内容]\n' + text.slice(0, 48000) }
        ]);
        let body = String(gen.text || '').trim();
        if (!body) { json(502, { err:'模型未返回内容', events:gen.events }); return; }
        // 容错：去掉模型可能带上的代码块围栏 / 开场白
        body = body.replace(/^```[a-zA-Z]*\s*\n/, '').replace(/\n```\s*$/, '').trim();
        const h1 = body.search(/^#\s+/m);
        if (h1 > 0) body = body.slice(h1).trim();
        const mProd = body.match(/^>\s*产品[：:]\s*(.+)$/m);
        const mCat  = body.match(/^>\s*分类[：:]\s*(.+)$/m);
        const mTitle= body.match(/^#\s*(.+)$/m);
        const product = (mProd ? mProd[1].trim() : '') || orig.replace(/\.[^.]+$/,'');
        const category = mCat ? mCat[1].trim() : '';
        const title = (mTitle ? mTitle[1].trim() : (product + ' · 资料整理'));
        const folder = resolveUploadFolder(hint || product);
        const folderKey = folder.key, folderName = folder.name;

        // 3) 归档：原始文件 + 生成的 md + manifest
        const dir = path.join(LIB_DIR, folderKey);
        fs.mkdirSync(path.join(dir, '_source'), { recursive:true });
        const stamp = Date.now().toString(36);
        const srcName = stamp + '-' + safeName(orig);
        fs.writeFileSync(path.join(dir, '_source', srcName), buf);
        const mdName = safeName(title).replace(/\.md$/i,'') + '-' + stamp + '.md';
        fs.writeFileSync(path.join(dir, mdName), body + '\n', 'utf-8');
        const slug = 'uploads/' + folderKey + '/' + Date.now().toString(36) + Math.random().toString(36).slice(2,6);
        const meta = { slug, title, folder:folderKey, folderName:folderName, category,
          source:orig, file:folderKey + '/' + mdName, createdAt:Date.now(),
          provider:gen.provider, model:gen.model, bytes:buf.length };
        let mf = [];
        try { mf = JSON.parse(fs.readFileSync(MANIFEST, 'utf-8')); if (!Array.isArray(mf)) mf = []; } catch (e) { mf = []; }
        mf.push(meta);
        fs.writeFileSync(MANIFEST, JSON.stringify(mf, null, 2), 'utf-8');

        // 4) 立即合入内存（阅读器 + 顾问检索都可见，无需重启）
        const page = { slug, title, kind:'uploads', folder:folderKey, folderName:folderName,
          category, keywords:[product, category].filter(Boolean), content:body,
          source:orig, createdAt:meta.createdAt };
        wikiPages.push(page);
        for (const c of splitChunks(page)) chunks.push(c);

        json(200, { ok:true, slug, title, folder:folderKey, folderName:folderName,
          category, provider:gen.provider, model:gen.model, chars:body.length, extractChars:text.length });
      } catch (e) {
        json(500, { err:'生成失败：' + e.message });
      } finally {
        if (tmp) { try { fs.unlinkSync(tmp); } catch (e) {} }
      }
    });
    return;
  }

  // wiki reader (auth)
  if (req.method === 'GET' && url === '/api/wiki/pages') {
    if (!needAuth(req, res)) return;
    json(200, { pages: wikiPages.map(p => ({ slug: p.slug, title: p.title, kind: p.kind })) });
    return;
  }
  const wikiPageMatch = url.match(/^\/api\/wiki\/page\/([\w\-\.\/]+)$/);
  if (req.method === 'GET' && wikiPageMatch) {
    if (!needAuth(req, res)) return;
    const p = wikiPages.find(x => x.slug === wikiPageMatch[1]);
    if (!p) { json(404, { err: 'not found' }); return; }
    json(200, { slug: p.slug, title: p.title, kind: p.kind, content: p.content });
    return;
  }
  if (req.method === 'GET' && url === '/api/wiki/search') {
    if (!needAuth(req, res)) return;
    const q = (req.url.split('q=')[1] || '').split('&')[0];
    json(200, { results: wikiSearch(decodeURIComponent(q || ''), 12) });
    return;
  }

  // public app meta (for shared links)
  const appMetaMatch = url.match(/^\/api\/app\/([\w-]+)\/public$/);
  if (req.method === 'GET' && appMetaMatch) {
    const app = (cfg.apps || []).find(a => a.id === appMetaMatch[1]);
    if (!app) { json(404, { err: 'app not found' }); return; }
    json(200, { id: app.id, name: app.name, desc: app.desc || '', kind: app.kind || 'chat' });
    return;
  }

  // app chat (public — for sharing)
  const chatMatch = url.match(/^\/api\/app\/([\w-]+)\/chat$/);
  if (req.method === 'POST' && chatMatch) {
    const app = (cfg.apps || []).find(a => a.id === chatMatch[1]);
    if (!app) { json(404, { err: 'app not found' }); return; }
    readBody(async raw => {
      const _t0 = Date.now();
      const _ip = clientIP(req);
      let message = '';
      let history = [];
      try {
        const b = JSON.parse(raw);
        message = (b.message || '').trim();
        if (Array.isArray(b.history)) {
          history = b.history
            .filter(h => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
            .slice(-8)
            .map(h => ({ role: h.role, content: h.content.trim().slice(0, 600) }));
        }
      } catch (e) {}
      if (!message) { json(400, { err: 'missing message' }); return; }

      // 指代轮只把历史里出现过的完整产品名补进检索词，不再拼接上一轮整段问题（避免词重复与查询污染）
      const retrQ = resolveRetrQuery(message, history);
      const intent = intentType(message) || intentType(retrQ);
      const isCompare = /对比|比较|区别|差异|哪[个款]更|选哪|这[两2一二三几]款|哪一个好|哪个划算/.test(message);
      const qvec = await embedQuery(retrQ);
      const hits = app.kb ? retrieve(retrQ, 12, qvec, intent, isCompare) : [];
      const context = hits.map(h => `【${(h.prefix || h.section || '').trim()}】\n${h.text}`).join('\n\n---\n\n').slice(0, 7000);
      const userPrompt = app.kb
        ? `参考以下商保中心知识库片段回答用户问题，不要编造知识库之外的产品与数据。\n\n[知识库]\n${context}\n\n[用户问题] ${message}`
        : message;
      const messages = [
        { role: 'system', content: app.systemPrompt || '你是一个乐于助人的助手。' },
        ...history,
        { role: 'user', content: userPrompt }
      ];
      if (history.length) {
        messages.splice(1, 0, { role: 'system', content: '以下是本轮对话之前的最近几轮问答（仅供参考指代关系，如「它/这款/该产品」指的是什么；不要重复回答已完成的内容）。' });
      }

      let headWritten = false;
      const ensureHead = (answeredBy) => {
        if (!headWritten) {
          headWritten = true;
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-cache',
            'Transfer-Encoding': 'chunked',
            'X-Accel-Buffering': 'no',
            'X-Answered-By': encodeURIComponent(answeredBy || '')
          });
        }
      };
      const models = (cfg.models || []).filter(m => m.enabled !== false);
      let answeredBy = 'fallback';
      let fullText = '';       // 模型原始输出（token 统计 / 排障用）
      let publishedText = '';  // 实际发给用户的、已自检清洗的文本
      let pending = '';        // 未成句的缓冲：整句发出前先检查一遍错别字
      const SENT_END = '。！？；\n';
      const flush = (force) => {
        let cut = -1;
        if (force) cut = pending.length;
        else {
          for (let i = pending.length - 1; i >= 0; i--) {
            if (SENT_END.includes(pending[i])) { cut = i + 1; break; }
          }
          if (cut <= 0) return;
        }
        const seg = pending.slice(0, cut);
        pending = pending.slice(cut);
        if (!seg) return;
        const clean = sanitizeAnswer(seg);
        if (!clean) return;
        publishedText += clean;
        ensureHead(answeredBy);
        res.write(clean);
      };
      const emit = (t) => { fullText += t; pending += t; flush(false); };
      const r = await callModelChain(models, messages, emit,
        (p, mdl) => { answeredBy = p + ' · ' + mdl; });
      const provider = r.provider, model = r.model, events = r.events;
      if (provider) ensureHead(provider + ' · ' + model);
      else {
        const fb = app.kb ? composeFallback(message, hits) : '所有模型暂时不可用，请稍后再试，或让管理员在工作台设置里检查模型配置。';
        answeredBy = 'fallback'; emit(fb);
      }
      flush(true);
      const issues = finalCheck(publishedText);
      if (issues.length) console.warn('[chat] selfcheck:', issues.join(', '));
      const plinks = matchProductLinks(publishedText || fullText);
      if (plinks.length) res.write('\n\n' + PL_SENTINEL + JSON.stringify(plinks) + PL_END);
      try {
        const hitProds = [];
        for (const p of PRODUCT_LINKS) {
          if ((p.aliases || []).some(al => al && (publishedText || fullText).includes(al))) hitProds.push(p.name);
        }
        const hitTopics = ANALYSIS_TOPICS.filter(t => t.re.test(message)).map(t => t.k);
        const hitTypes = INSURANCE_TYPES.filter(t => t.re.test(message)).map(t => t.k);
        // 年龄区间：先按问句判断；问句无线索时按推荐产品反推（推荐少儿险→少儿，老年/防癌险→老人，有推荐→成年人），纯参数问答才留「未明确」
        let hitAge = anaAge(message);
        if (hitAge === '未明确') {
          const ps = hitProds.join(' ');
          if (/少儿|儿童|婴|幼儿|学生|青少年/.test(ps)) hitAge = '少儿（0-17 岁）';
          else if (/老年|防癌|孝亲/.test(ps)) hitAge = '老人（60 岁以上）';
          else if (hitProds.length) hitAge = '成年人（18-59 岁）';
        }
        anaRecord(hitTopics, hitTypes, hitAge, hitProds);
      } catch (e) { console.error('analysis record', e.message); }
      if (events.length) console.log('[chat]', app.id, events.join(' | '));
      auditRecord({
        ip: _ip, app: app.id, q: message.slice(0, 600), a: (publishedText || fullText).slice(0, 4000),
        tin: (r.usage && r.usage.prompt_tokens) || estTok(userPrompt),
        tout: (r.usage && r.usage.completion_tokens) || estTok(fullText),
        real: !!(r.usage && r.usage.prompt_tokens),
        model: answeredBy, ms: Date.now() - _t0
      });
      res.end();
    });
    return;
  }

  // audit (算力审计，仅管理员登录可用)
  if (req.method === 'GET' && url === '/api/audit/summary') {
    if (!needAuth(req, res)) return;
    auditPrune();
    const ips = {};
    for (const r of AUDIT) {
      const o = ips[r.ip] || (ips[r.ip] = { ip: r.ip, count: 0, tokens: 0, last: 0 });
      o.count++; o.tokens += (r.tin || 0) + (r.tout || 0); if (r.t > o.last) o.last = r.t;
    }
    const list = Object.values(ips).sort((a, b) => b.last - a.last);
    const unknown = list.filter(x => !isPrivateIP(x.ip) && !geoFresh(x.ip)).slice(0, 20);
    await Promise.all(unknown.map(x => geoLookup(x.ip)));
    list.forEach(x => { x.geo = isPrivateIP(x.ip) ? '本地 / 局域网' : (GEO[x.ip] ? GEO[x.ip].loc : '未知'); });
    json(200, {
      ok: true, records: AUDIT.length,
      totalQ: list.reduce((a, x) => a + x.count, 0),
      totalTokens: list.reduce((a, x) => a + x.tokens, 0),
      ips: list
    });
    return;
  }
  const auditIpMatch = url.match(/^\/api\/audit\/ip\/(.+)$/);
  if (req.method === 'GET' && auditIpMatch) {
    if (!needAuth(req, res)) return;
    const ip = decodeURIComponent(auditIpMatch[1]);
    const recs = AUDIT.filter(r => r.ip === ip).sort((a, b) => b.t - a.t).slice(0, 200)
      .map(r => ({ t: r.t, q: r.q, a: r.a, tin: r.tin, tout: r.tout, real: !!r.real, model: r.model, ms: r.ms, app: r.app }));
    json(200, { ok: true, ip, geo: isPrivateIP(ip) ? '本地 / 局域网' : (GEO[ip] ? GEO[ip].loc : ''), records: recs });
    return;
  }
  if (req.method === 'POST' && url === '/api/audit/delete') {
    if (!needAuth(req, res)) return;
    readBody(raw => {
      let ip = '', all = false;
      try { const b = JSON.parse(raw); ip = b.ip || ''; all = !!b.all; } catch (e) {}
      const before = AUDIT.length;
      AUDIT = all ? [] : AUDIT.filter(r => r.ip !== ip);
      auditSave();
      json(200, { ok: true, deleted: before - AUDIT.length });
    });
    return;
  }

  // analysis (问题及产品推荐分析，仅管理员登录可用)
  if (req.method === 'GET' && url.startsWith('/api/analysis')) {
    if (!needAuth(req, res)) return;
    let days = 7;
    const m = url.match(/[?&]days=(\d+)/);
    if (m && [7, 30, 180].includes(+m[1])) days = +m[1];
    anaPrune();
    const cut = Date.now() - days * 24 * 3600 * 1000;
    const recs = ANA.filter(x => x.t >= cut);
    const hot = {};
    for (const r of recs) for (const k of (r.topics || [])) hot[k] = (hot[k] || 0) + 1;
    const hotspots = Object.entries(hot).map(([k, count]) => ({ k, count })).sort((a, b) => b.count - a.count);
    const prods = {};
    for (const r of recs) for (const name of (r.products || [])) prods[name] = (prods[name] || 0) + 1;
    const products = Object.entries(prods).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
    // 险种咨询排行
    const tys = {};
    for (const r of recs) for (const k of (r.types || [])) tys[k] = (tys[k] || 0) + 1;
    const types = Object.entries(tys).map(([k, count]) => ({ k, count })).sort((a, b) => b.count - a.count);
    // 年龄区间分布（历史记录无 age 字段归入「未明确」）
    const ags = {};
    for (const r of recs) { const k = r.age || '未明确'; ags[k] = (ags[k] || 0) + 1; }
    const ages = Object.entries(ags).map(([k, count]) => ({ k, count })).sort((a, b) => b.count - a.count);
    // 提问趋势：7/30天按天，180天按周
    const dayMs = 24 * 3600 * 1000;
    const byDay = days <= 30;
    const nb = byDay ? days : Math.ceil(days / 7);
    const bsize = byDay ? dayMs : 7 * dayMs;
    const now = Date.now();
    const buckets = [];
    for (let i = nb - 1; i >= 0; i--) {
      const end = now - i * bsize, start = end - bsize;
      const de = new Date(end);
      const label = byDay
        ? (de.getMonth() + 1) + '-' + String(de.getDate()).padStart(2, '0')
        : Math.round((now - end) / (7 * dayMs)) + '周前';
      buckets.push({ label, n: recs.filter(x => x.t > start && x.t <= end).length });
    }
    const dayText = days === 7 ? '近一周' : days === 30 ? '近一个月' : '近半年';
    const tt = hotspots.slice(0, 3), tp = products.slice(0, 3), ty = types.slice(0, 2), ta = ages.slice(0, 2);
    let conclusion;
    if (!recs.length) {
      conclusion = dayText + '暂无提问数据。应用上线后，每次提问与产品推荐会自动计入统计。';
    } else {
      conclusion = dayText + '共收到 ' + recs.length + ' 次提问。\n'
        + (tt.length ? '客户最关心的是：' + tt.map(x => x.k + '（' + x.count + ' 次）').join('、') + '。\n' : '')
        + (ty.length ? '咨询最多的险种：' + ty.map(x => x.k + '（' + x.count + ' 次）').join('、') + '。\n' : '')
        + (ta.length ? '提问人群集中在：' + ta.map(x => x.k + '（' + x.count + ' 条）').join('、') + '。\n' : '')
        + (tp.length ? '被推荐最多的产品：' + tp.map(x => x.name + '（' + x.count + ' 次）').join('、') + '。\n' : '该时段暂无产品被推荐。\n')
        + (tp.length && tt.length ? '主推建议：将「' + tp[0].name + '」作为现阶段主推产品，介绍时优先回应客户最关注的「' + tt[0].k + '」' + (ty.length ? '与「' + ty[0].k + '」需求' : '') + '，用该产品的对应优势组织推荐话术。' : '');
    }
    json(200, { ok: true, days, total: recs.length, hotspots, products, types, ages, buckets, conclusion });
    return;
  }

  // pub (distribution)
  if (req.method === 'GET' && url.startsWith('/pub/')) {
    const name = path.basename(url.slice(5));
    const fp = path.join(ROOT, 'pub', name);
    if (fs.existsSync(fp)) {
      const ext = path.extname(name).toLowerCase();
      const mime = ext === '.zip' ? 'application/zip' : ext === '.exe' ? 'application/octet-stream' : 'text/plain; charset=utf-8';
      res.writeHead(200, { 'Content-Type': mime });
      res.end(fs.readFileSync(fp));
    } else { json(404, { err: 'not found' }); }
    return;
  }
  json(404, { err: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  const cfg = loadConfig();
  console.log(`商保中心工作台 running at http://0.0.0.0:${PORT}  (apps=${cfg.apps.length}, models=${(cfg.models || []).length}, kbChunks=${chunks.length}, wikiPages=${wikiPages.length})`);
});
