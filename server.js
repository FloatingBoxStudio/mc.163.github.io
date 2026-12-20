#!/usr/bin/env node
'use strict';
/**
 * MC 模组 AI 工坊 - 后端
 * 零第三方依赖，Node 18+ 直接运行： DEEPSEEK_API_KEY=sk-xxx ADMIN_PASSWORD=你的管理密码 node server.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const net = require('net');
const tls = require('tls');

const ROOT = __dirname;
// 读取同目录 .env（如存在），方便在手机/电脑上直接改配置
try {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
} catch (e) {}
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const PACK_DIR = path.join(DATA_DIR, 'packs');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE || 'https://api.tokenrouter.com/v1').replace(/\/+$/, '');
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'moonshotai/kimi-k3';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123456';
// 发信邮箱（用于注册邮箱验证码 / 新设备登录验证码），不配则退回图形人机验证
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_SECURE = !/^(0|false|no)$/i.test(process.env.SMTP_SECURE || '1');
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;
const SMTP_CONFIGURED = !!(SMTP_HOST && SMTP_FROM);
const ADMIN_TOKEN = crypto.createHmac('sha256', 'mc-ai-admin-v1').update(ADMIN_PASSWORD).digest('hex');
// 访问控制：管理后台 IP 白名单（逗号分隔，支持 192.168.1.* 通配）；ADMIN_LOCAL_ONLY=1 时仅本机可管理
const ADMIN_ALLOW_IPS = (process.env.ADMIN_ALLOW_IPS || '').split(',').map(x => x.trim()).filter(Boolean);
const ADMIN_LOCAL_ONLY = /^(1|true|yes)$/i.test(process.env.ADMIN_LOCAL_ONLY || '');
const TRUST_PROXY = /^(1|true|yes)$/i.test(process.env.TRUST_PROXY || '');
const MAX_UPLOAD = 30 * 1024 * 1024;
const MAX_BODY = 8 * 1024 * 1024;

const DEFAULT_PROMPT = [
  '你是「MC 模组 AI 工坊」里的资深《我的世界》模组开发工程师，精通 Java 版（Fabric / Forge / NeoForge，1.20.x~1.21.x）和基岩版（行为包 behavior_pack + 资源包 resource_pack，manifest.json 的 format_version 2，1.20.x 版本）模组开发。',
  '',
  '必须遵守的规则：',
  '1. 不要编造不存在的 API、类名或字段；不确定时明确说明，并给出保守可用的写法。',
  '2. 回答要完整可运行：不省略代码，不写“// 其余代码同上”之类省略。',
  '3. 每个要交付给用户的文件，必须用下面的格式单独输出（路径相对于模组根目录，不要以 / 开头）：',
  '```文件:相对路径',
  '完整文件内容',
  '```',
  '例如：',
  '```文件:src/main/resources/fabric.mod.json',
  '{ ... }',
  '```',
  '4. 基岩版行为包/资源包分别给出 manifest.json、pack_icon 说明（图片无法生成，写占位说明即可）、scripts（如果用到 @minecraft/server，注明需要的模块版本）等文件。',
  '5. Java 版按 Fabric 或 Forge 其中一种给出完整工程结构（build.gradle、gradle.properties、fabric.mod.json / mods.toml、主类、mixin 配置等），并在开头说明目标 MC 版本与加载器版本。',
  '6. 用中文回答；解释简洁，代码带必要注释。',
  '7. 用户要求“矫正/检查”时，逐个文件检查语法、导入、版本兼容与逻辑错误，然后按同样格式输出修正后的完整文件。',
  '8. 如果用户提供了图片识别结果、网页内容或上传的文本，要结合这些资料回答。',
  '9. 不要输出与任务无关的内容；不要声称你已经编译或测试过代码（你无法真正编译），可以说明需要注意的测试点。'
].join('\n');

for (const d of [DATA_DIR, UPLOAD_DIR, PACK_DIR]) fs.mkdirSync(d, { recursive: true });

function defaultDB() {
  return {
    users: {}, codes: {}, sessions: {}, files: {}, packs: {},
    settings: {
      systemPrompt: DEFAULT_PROMPT,
      checkinPoints: 20,
      charsPerPoint: 1000,
      streakBonus: 100,
      unlimitedDays: 30,
      vision: { baseUrl: '', model: '', apiKey: '' },
      latestVersion: '1.0.0',
      minVersion: '1.0.0',
      updateUrl: '',
      updateNote: '',
      maintenance: { on: false, message: '系统维护中，请稍后再试' }
    }
  };
}
let db;
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { db = defaultDB(); }
for (const k of ['users', 'codes', 'sessions', 'files', 'packs', 'captchas', 'emailCodes']) if (!db[k]) db[k] = {};
db.settings = Object.assign(defaultDB().settings, db.settings || {});
db.settings.vision = Object.assign({ baseUrl: '', model: '', apiKey: '' }, db.settings.vision || {});
db.settings.maintenance = Object.assign({ on: false, message: '系统维护中，请稍后再试' }, db.settings.maintenance || {});
// 清理 60 天前的会话
for (const [t, s] of Object.entries(db.sessions)) if (Date.now() - (s.createdAt || 0) > 60 * 86400e3) delete db.sessions[t];
function saveDB() { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); }
saveDB();
// 预置无限积分普通账号：666 / adman666@163.com / Adc147258
if (!Object.values(db.users).some(u => u.username === '666')) {
  db.users['u666'] = { id: 'u666', username: '666', email: 'adman666@163.com', passHash: hashPassword('Adc147258'), points: 0, streak: 0, lastCheckin: '', unlimited: true, createdAt: new Date().toISOString(), banned: false };
  saveDB();
}

/* ---------------- 工具 ---------------- */
const now = () => Date.now();
const shanghaiDate = (ts = Date.now()) => new Date(ts + 8 * 3600e3).toISOString().slice(0, 10);
function cmpVer(a, b) { const x = String(a).split('.').map(n => parseInt(n, 10) || 0); const y = String(b).split('.').map(n => parseInt(n, 10) || 0); for (let i = 0; i < Math.max(x.length, y.length); i++) { const p = x[i] || 0, q = y[i] || 0; if (p !== q) return p > q ? 1 : -1; } return 0; }
const uid = (p) => p + crypto.randomBytes(6).toString('hex');
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function randomCode() {
  const seg = () => Array.from(crypto.randomBytes(4)).map(b => CODE_CHARS[b % CODE_CHARS.length]).join('');
  return 'MC-' + seg() + '-' + seg() + '-' + seg() + '-' + seg();
}
function hashPassword(pw, salt) {
  const s = salt || crypto.randomBytes(16).toString('hex');
  return s + ':' + crypto.scryptSync(String(pw), s, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  try {
    const [s, h] = String(stored).split(':');
    const h2 = crypto.scryptSync(String(pw), s, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(h2, 'hex'));
  } catch (e) { return false; }
}
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
  res.end(body);
}
function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    req.on('data', c => {
      if (done) return;
      size += c.length;
      if (size > limit) { done = true; reject(Object.assign(new Error('内容过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}
async function readJSON(req) {
  const b = await readBody(req);
  try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { throw Object.assign(new Error('JSON 格式错误'), { status: 400 }); }
}
function publicUser(u) { return { id: u.id, username: u.username, email: u.email, points: u.points, unlimited: !!u.unlimited, streak: u.streak || 0, createdAt: u.createdAt, lastCheckin: u.lastCheckin || '' }; }
function checkCaptcha(b) { const id = String(b.captchaId || ''); const ans = String(b.captchaAnswer || '').trim(); const c = db.captchas[id]; if (!c) return '验证码已过期，请点图换一题重试'; delete db.captchas[id]; if (c.exp <= now()) return '验证码已过期，请点图换一题重试'; if (c.ans !== ans) return '人机验证答案不对，请重新计算'; return ''; }

/* ---------------- 邮件发送（零依赖 SMTP，支持 465 SSL 与 STARTTLS） ---------------- */
function smtpSend(to, subject, text) {
  return new Promise((resolve, reject) => {
    let sock, buf = '', done = false; const waiters = [], pending = [];
    const fail = e => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} reject(e); };
    const onData = d => { buf += d.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (/^\d{3}-/.test(line)) continue; const w = waiters.shift(); if (w) w(line); else pending.push(line); } };
    const attach = s => { s.on('data', onData); s.on('error', fail); s.setTimeout(20000, () => fail(new Error('连接邮件服务器超时'))); };
    sock = SMTP_SECURE ? tls.connect({ host: SMTP_HOST, port: SMTP_PORT, servername: SMTP_HOST }) : net.connect(SMTP_PORT, SMTP_HOST);
    attach(sock);
    const next = () => pending.length ? Promise.resolve(pending.shift()) : new Promise(res => waiters.push(res));
    const cmd = async (line, codes) => { if (line !== null) sock.write(line + '\r\n'); const r = await next(); const c = Number(r.slice(0, 3)); if (codes && !codes.includes(c)) throw new Error('邮件服务器返回 ' + r); return r; };
    (async () => {
      try {
        await next();
        const ehlo = await cmd('EHLO mcai-studio', [250]);
        if (!SMTP_SECURE && /STARTTLS/i.test(ehlo)) {
          await cmd('STARTTLS', [220]);
          sock.removeListener('data', onData);
          const plain = sock; sock = tls.connect({ socket: plain, servername: SMTP_HOST });
          attach(sock);
          await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
          await cmd('EHLO mcai-studio', [250]);
        }
        if (SMTP_USER) { await cmd('AUTH LOGIN', [334]); await cmd(Buffer.from(SMTP_USER).toString('base64'), [334]); await cmd(Buffer.from(SMTP_PASS).toString('base64'), [235]); }
        await cmd('MAIL FROM:<' + SMTP_FROM + '>', [250]);
        await cmd('RCPT TO:<' + to + '>', [250, 251]);
        await cmd('DATA', [354]);
        const b64 = Buffer.from(text, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
        const msg = ['From: <' + SMTP_FROM + '>', 'To: <' + to + '>', 'Subject: =?UTF-8?B?' + Buffer.from(subject, 'utf8').toString('base64') + '?=', 'Date: ' + new Date().toUTCString(), 'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@mcai>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64].join('\r\n');
        sock.write(msg + '\r\n.\r\n');
        const after = await next(); if (Number(after.slice(0, 3)) !== 250) throw new Error('邮件被拒收：' + after);
        try { sock.write('QUIT\r\n'); } catch (_) {}
        done = true; sock.end(); resolve();
      } catch (e) { fail(e); }
    })();
  });
}
/* ---------------- 邮箱验证码（6 位数字，5 分钟有效，一次性） ---------------- */
const EMAIL_CODE_TTL = 5 * 60 * 1000;
function isEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s); }
function maskEmail(e) { const p = String(e).split('@'); return (p[0].length <= 2 ? p[0][0] + '*' : p[0].slice(0, 2) + '***') + '@' + p[1]; }
async function sendEmailCode(purpose, email) {
  const key = purpose + ':' + email, t = now(); const rec = db.emailCodes[key] || {};
  if (rec.sentAt && t - rec.sentAt < 60000) throw Object.assign(new Error('发送太频繁，请 ' + Math.ceil((60000 - (t - rec.sentAt)) / 1000) + ' 秒后再试'), { status: 429 });
  if (!rec.hourStart || t - rec.hourStart > 3600000) { rec.hourStart = t; rec.hourCount = 0; }
  if ((rec.hourCount || 0) >= 8) throw Object.assign(new Error('该邮箱本小时发送次数过多，请稍后再试'), { status: 429 });
  const code = String(crypto.randomInt(100000, 1000000));
  const subject = 'MC 模组 AI 工坊 邮箱验证码';
  const text = '你的验证码是：' + code + '\n\n' + (purpose === 'register' ? '用于注册账号。' : '用于在新设备上登录你的账号。') + '\n验证码 5 分钟内有效，只能使用一次。如非本人操作，请忽略本邮件。';
  try { await smtpSend(email, subject, text); } catch (e) { throw Object.assign(new Error('验证码邮件发送失败：' + e.message), { status: 502 }); }
  db.emailCodes[key] = { code, exp: t + EMAIL_CODE_TTL, sentAt: t, attempts: 0, hourStart: rec.hourStart, hourCount: (rec.hourCount || 0) + 1 };
  for (const [k, v] of Object.entries(db.emailCodes)) if (v.exp + 3600000 <= t) delete db.emailCodes[k];
  saveDB();
}
function checkEmailCode(purpose, email, code) {
  const key = purpose + ':' + email, c = db.emailCodes[key];
  if (!c) return '请先点「发送验证码」获取邮箱验证码';
  if (c.exp <= now()) { delete db.emailCodes[key]; saveDB(); return '邮箱验证码已过期（5 分钟有效），请重新发送'; }
  c.attempts = (c.attempts || 0) + 1;
  if (c.attempts > 5) { delete db.emailCodes[key]; saveDB(); return '验证码错误次数过多，请重新发送'; }
  if (String(code || '').trim() !== c.code) { saveDB(); return '邮箱验证码不对，请检查邮件'; }
  delete db.emailCodes[key]; saveDB(); return '';
}

/* ---------------- 卡密 ---------------- */
function deviceExpiry(userId, deviceId) {
  let max = 0;
  for (const c of Object.values(db.codes)) {
    if (c.userId === userId && c.deviceId === deviceId && !c.disabled && c.expiresAt) max = Math.max(max, c.expiresAt);
  }
  return max;
}
function activateCode(codeStr, userId, deviceId) {
  const key = String(codeStr || '').trim();
  if (!key) return { error: '请输入卡密' };
  const c = db.codes[key];
  if (!c) return { error: '卡密不存在' };
  if (c.disabled) return { error: '该卡密已失效' };
  if (c.userId && c.userId !== userId) return { error: '该卡密不属于当前账号' };
  if (c.deviceId && c.deviceId !== deviceId) return { error: '该卡密已绑定其他设备，一张卡密只能一台设备使用' };
  if (c.expiresAt && c.expiresAt <= now()) return { error: '该卡密已到期' };
  if (!c.activatedAt) {
    const cur = deviceExpiry(userId, deviceId);
    const base = Math.max(now(), cur);
    c.activatedAt = now();
    c.expiresAt = base + c.minutes * 60000;
    c.deviceId = deviceId;
    c.userId = userId;
  }
  return { code: c };
}
function codeStatus(c) {
  if (c.disabled) return 'disabled';
  if (c.expiresAt && c.expiresAt <= now()) return 'expired';
  if (c.activatedAt) return 'active';
  return 'unused';
}

/* ---------------- 访问控制 ---------------- */
function clientIp(req) {
  if (TRUST_PROXY) { const x = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (x) return x; }
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}
function adminIpAllowed(req) {
  const ip = clientIp(req);
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ADMIN_ALLOW_IPS.length) return ADMIN_ALLOW_IPS.some(p => p === '*' || (p.endsWith('*') ? ip.startsWith(p.slice(0, -1)) : ip === p));
  return !ADMIN_LOCAL_ONLY;
}

/* ---------------- 认证 ---------------- */
function auth(req) {
  const h = req.headers['authorization'] || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const sess = token && db.sessions[token];
  if (!sess) return null;
  const user = db.users[sess.userId];
  if (!user) return null;
  if (user.banned) return { banned: true };
  return { user, sess, token };
}

/* ---------------- 外部访问 ---------------- */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0.0.0.0') return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe80:/i.test(h)) return true;
  return false;
}
async function fetchLink(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch (e) { return '【链接无效】' + raw; }
  if (!/^https?:$/.test(u.protocol)) return '【仅支持 http/https 链接】' + raw;
  if (isPrivateHost(u.hostname)) return '【出于安全考虑，不能访问内网地址】' + raw;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch(u.href, { signal: ctrl.signal, redirect: 'follow', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MCModAI/1.0)' } });
    const ct = r.headers.get('content-type') || '';
    const text = await r.text();
    if (!/text|json|xml|html|javascript/i.test(ct)) return '【链接内容不是文本，无法读取】' + raw;
    const title = ((text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
    const plain = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 6000);
    return '【网页链接】' + raw + '\n标题：' + title + '\n内容：' + plain;
  } catch (e) {
    return '【链接读取失败】' + raw + '（' + e.message + '）';
  } finally { clearTimeout(t); }
}
async function describeFile(f) {
  const mime = f.mime || '';
  if (mime.startsWith('image/')) {
    const v = db.settings.vision;
    if (v.baseUrl && v.model && v.apiKey) {
      try {
        const b64 = fs.readFileSync(f.path).toString('base64');
        const r = await fetch(v.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + v.apiKey },
          body: JSON.stringify({ model: v.model, max_tokens: 1000, messages: [{ role: 'user', content: [
            { type: 'text', text: '请用中文详细描述这张图片的内容，尤其是与《我的世界》模组开发相关的界面、报错信息、代码、贴图或素材细节。' },
            { type: 'image_url', image_url: { url: 'data:' + mime + ';base64,' + b64 } }
          ] }] })
        });
        const j = await r.json();
        const d = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        if (d) return '【用户上传的图片 ' + f.name + ' 的识别结果】\n' + d;
      } catch (e) { /* 忽略，走兜底 */ }
    }
    return '【用户上传了图片 ' + f.name + '，但后台未配置视觉模型，无法识别图片内容。请告诉用户：可以用文字描述图片内容，或请管理员在管理后台配置视觉模型。】';
  }
  if (mime.startsWith('video/')) return '【用户上传了视频 ' + f.name + '（' + Math.round(f.size / 1024) + 'KB），当前无法解析视频画面，只能作为附件保存与打包下载。请告诉用户这一点。】';
  if (mime.startsWith('text/') || /\.(json|js|txt|md|java|mcfunction|lang|mcmeta|properties|toml|gradle|yml|yaml)$/i.test(f.name)) {
    let t = ''; try { t = fs.readFileSync(f.path, 'utf8').slice(0, 8000); } catch (e) {}
    return '【用户上传的文本文件 ' + f.name + '】\n' + t;
  }
  return '【用户上传了文件 ' + f.name + '（' + (mime || '未知类型') + '，' + Math.round(f.size / 1024) + 'KB）】';
}
async function callDeepSeek(messages) {
  if (!DEEPSEEK_API_KEY) throw Object.assign(new Error('后端未配置 AI Key：请在 .env 里设置 DEEPSEEK_API_KEY 后重启'), { status: 500 });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const r = await fetch(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DEEPSEEK_API_KEY },
      body: JSON.stringify({ model: DEEPSEEK_MODEL, messages, max_tokens: 8000, temperature: 0.2, stream: false })
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) {
      const msg = (j && j.error && j.error.message) || ('HTTP ' + r.status);
      let friendly = 'AI 接口返回错误：' + msg;
      if (/insufficient balance|insufficient_user_quota/i.test(msg)) friendly = 'AI 账户余额不足：请管理员到 AI 服务商后台（tokenrouter）充值后再试';
      else if (/invalid.*api.*key|authentication/i.test(msg)) friendly = 'API Key 无效，请管理员检查 .env 里的 DEEPSEEK_API_KEY';
      else if (/model_access_denied|does not have access to the requested model/i.test(msg)) friendly = '当前 Key 无权调用该模型：请检查 .env 里的 DEEPSEEK_MODEL（中转站模型名需与后台完全一致，区分大小写）或到中转站后台允许该模型';
      else if (/model.*not.*(found|exist)|unknown model/i.test(msg)) friendly = '模型不存在：请检查 .env 里的 DEEPSEEK_MODEL';
      throw Object.assign(new Error(friendly), { status: 502 });
    }
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw Object.assign(new Error('AI 接口请求超时，请重试'), { status: 504 });
    throw e;
  } finally { clearTimeout(timer); }
}

/* ---------------- ZIP 打包 ---------------- */
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function safeZipPath(p) {
  return String(p).replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(s => s && s !== '.' && s !== '..').join('/').slice(0, 200) || 'file.txt';
}
function makeZip(entries) {
  const chunks = []; const central = []; let offset = 0;
  const d = new Date();
  const dosTime = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = e.data;
    const crc = crc32(data);
    const comp = zlib.deflateRawSync(data);
    const useDeflate = comp.length < data.length;
    const body = useDeflate ? comp : data;
    const method = useDeflate ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/* ---------------- 静态文件 ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(res, file) {
  const fp = path.join(PUBLIC_DIR, file);
  if (!fp.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
    if (file === 'index.html') {
      const html = data.toString('utf8').replace(/__APP_VERSION__/g, db.settings.latestVersion);
      res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
      return res.end(html);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

/* ---------------- 路由 ---------------- */
async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const method = req.method;

  if (method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-admin-token', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' }); return res.end(); }

  // 静态
  if (method === 'GET' && (p === '/' || p === '/admin' || p === '/index.html')) return serveStatic(res, 'index.html');
  if (method === 'GET' && /^\/[a-zA-Z0-9_.-]+$/.test(p) && fs.existsSync(path.join(PUBLIC_DIR, p.slice(1)))) return serveStatic(res, p.slice(1));

  // ===== 人机验证题目（公开）=====
  if (p === '/api/captcha' && method === 'GET') {
    const a = 1 + Math.floor(Math.random() * 9), b = 1 + Math.floor(Math.random() * 9);
    let q, ans;
    if (Math.random() < 0.5) { q = a + ' + ' + b + ' = ?'; ans = a + b; } else { const x = Math.max(a, b), y = Math.min(a, b); q = x + ' - ' + y + ' = ?'; ans = x - y; }
    const id = crypto.randomBytes(8).toString('hex');
    db.captchas[id] = { ans: String(ans), exp: now() + 300000 };
    for (const [k, v] of Object.entries(db.captchas)) if (v.exp <= now()) delete db.captchas[k];
    return send(res, 200, { id, question: q });
  }
  // ===== 版本信息（公开）=====
  if (p === '/api/version' && method === 'GET') {
    const s = db.settings;
    return send(res, 200, { latest: s.latestVersion, minVersion: s.minVersion, updateUrl: s.updateUrl || '', updateNote: s.updateNote || '', maintenance: { on: !!(s.maintenance && s.maintenance.on), message: (s.maintenance && s.maintenance.message) || '' }, serverNow: now() });
  }
  // ===== 强制更新：低于最低可用版本的客户端，所有业务接口一律 426 =====
  if (p.startsWith('/api/') && !p.startsWith('/api/admin') && !p.startsWith('/api/download/') && p !== '/api/version') {
    const cv = String(req.headers['x-app-version'] || '0.0.0');
    if (cmpVer(cv, db.settings.minVersion) < 0) {
      return send(res, 426, { error: '软件已发布新版本 v' + db.settings.latestVersion + '，请更新后使用', code: 'UPDATE_REQUIRED', latest: db.settings.latestVersion, minVersion: db.settings.minVersion, updateUrl: db.settings.updateUrl || '', updateNote: db.settings.updateNote || '' });
    }
  }

  // ===== 维护模式：远程开关一开，所有用户立即不可用 =====
  if (p.startsWith('/api/') && !p.startsWith('/api/admin') && !p.startsWith('/api/download/') && p !== '/api/version') {
    if (db.settings.maintenance && db.settings.maintenance.on) {
      return send(res, 503, { error: db.settings.maintenance.message || '系统维护中，请稍后再试', code: 'MAINTENANCE' });
    }
  }

  // ===== 邮箱验证码（注册用，公开）=====
  if (p === '/api/email/send' && method === 'POST') {
    const b = await readJSON(req);
    const purpose = b.purpose === 'login' ? 'login' : 'register';
    const email = String(b.email || '').trim().toLowerCase().slice(0, 100);
    if (!SMTP_CONFIGURED) return send(res, 501, { error: '管理员还没有配置发信邮箱（.env 里的 SMTP_HOST / SMTP_USER / SMTP_PASS），暂时无法发送邮箱验证码', code: 'SMTP_NOT_CONFIGURED' });
    if (purpose === 'register') {
      if (!isEmail(email)) return send(res, 400, { error: '请输入正确的邮箱地址' });
      if (Object.values(db.users).some(x => x.email === email)) return send(res, 409, { error: '该邮箱已被注册，直接登录即可' });
      try { await sendEmailCode('register', email); } catch (e) { return send(res, e.status || 502, { error: e.message }); }
      return send(res, 200, { ok: true, message: '验证码已发送到 ' + maskEmail(email) + '，5 分钟内有效' });
    }
    // 登录：需账号密码正确才发（防刷）
    const account = String(b.account || '').trim().toLowerCase();
    const user = Object.values(db.users).find(x => x.username.toLowerCase() === account || (x.email && x.email === account));
    if (!user || !verifyPassword(String(b.password || ''), user.passHash)) return send(res, 401, { error: '账号或密码错误' });
    if (!user.email) return send(res, 400, { error: '该账号没有绑定邮箱，无法发送邮箱验证码，请联系管理员' });
    try { await sendEmailCode('login', user.email); } catch (e) { return send(res, e.status || 502, { error: e.message }); }
    return send(res, 200, { ok: true, message: '验证码已发送到 ' + maskEmail(user.email) + '，5 分钟内有效' });
  }

  // ===== 账号 =====
  if (p === '/api/register' && method === 'POST') {
    const b = await readJSON(req);
    const capErr = checkCaptcha(b); if (capErr) return send(res, 400, { error: capErr });
    let username = String(b.username || '').trim().slice(0, 20);
    const email = String(b.email || '').trim().toLowerCase().slice(0, 100);
    const password = String(b.password || '');
    if (password.length < 6) return send(res, 400, { error: '密码至少 6 位' });
    if (SMTP_CONFIGURED && !isEmail(email)) return send(res, 400, { error: '请输入正确的邮箱，注册需要邮箱接收验证码' });
    if (email && !isEmail(email)) return send(res, 400, { error: '邮箱格式不对' });
    const users = Object.values(db.users);
    if (username && users.some(x => x.username.toLowerCase() === username.toLowerCase())) return send(res, 409, { error: '该用户名已被使用，换一个或留空' });
    if (email && users.some(x => x.email === email)) return send(res, 409, { error: '该邮箱已被注册，直接登录即可' });
    if (SMTP_CONFIGURED) { const ec = checkEmailCode('register', email, b.emailCode); if (ec) return send(res, 400, { error: ec, code: 'EMAIL_CODE_INVALID' }); }
    if (!username) { let n; do { n = '玩家' + (1000 + Math.floor(Math.random() * 9000)); } while (users.some(x => x.username === n)); username = n; }
    const user = { id: uid('u'), username, email, passHash: hashPassword(password), points: 0, streak: 0, lastCheckin: '', unlimited: false, createdAt: now(), banned: false, devices: [], emailVerified: !!SMTP_CONFIGURED };
    db.users[user.id] = user; saveDB();
    return send(res, 200, { ok: true, username, message: '注册成功，你的登录账号：' + username });
  }

  if (p === '/api/login' && method === 'POST') {
    const b = await readJSON(req);
    const capErr = checkCaptcha(b); if (capErr) return send(res, 400, { error: capErr });
    const account = String(b.account || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!account) return send(res, 400, { error: '请输入用户名或邮箱' });
    const user = Object.values(db.users).find(x => x.username.toLowerCase() === account || (x.email && x.email === account));
    if (!user || !verifyPassword(password, user.passHash)) return send(res, 401, { error: '账号或密码错误' });
    if (user.banned) return send(res, 403, { error: '账号已被封禁' });
    const deviceId = String(b.deviceId || '').slice(0, 80);
    const devices = Array.isArray(user.devices) ? user.devices : (user.devices = []);
    const newDevice = SMTP_CONFIGURED && user.email && !user.skipEmailVerify && !devices.includes(deviceId);
    if (newDevice) {
      if (!b.emailCode) {
        try { await sendEmailCode('login', user.email); } catch (e) { if (e.status !== 429) return send(res, e.status || 502, { error: e.message }); }
        return send(res, 403, { code: 'EMAIL_CODE_REQUIRED', email: maskEmail(user.email), error: '这是新设备登录，验证码已发送到 ' + maskEmail(user.email) + '（5 分钟内有效），请输入邮箱验证码' });
      }
      const ec = checkEmailCode('login', user.email, b.emailCode);
      if (ec) return send(res, 400, { error: ec, code: 'EMAIL_CODE_INVALID' });
      devices.push(deviceId); user.devices = devices.slice(-10);
    }
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = { userId: user.id, deviceId, createdAt: now() };
    saveDB();
    return send(res, 200, { token, user: publicUser(user) });
  }

  // 以下需要登录态
  const a = auth(req);
  const needAuth = p.startsWith('/api/') && !p.startsWith('/api/admin') && !p.startsWith('/api/download/') && p !== '/api/register' && p !== '/api/login' && p !== '/api/captcha' && p !== '/api/email/send';
  if (needAuth) {
    if (!a) return send(res, 401, { error: '请先登录' });
    if (a.banned) return send(res, 403, { error: '账号已被封禁' });
  }

  if (p === '/api/logout' && method === 'POST') { delete db.sessions[a.token]; saveDB(); return send(res, 200, { ok: true }); }

  if (p === '/api/me' && method === 'GET') {
    const s = db.settings;
    return send(res, 200, { user: publicUser(a.user), serverNow: now(), todayChecked: a.user.lastCheckin === shanghaiDate(),
      settings: { checkinPoints: s.checkinPoints, charsPerPoint: s.charsPerPoint, streakBonus: s.streakBonus, unlimitedDays: s.unlimitedDays, visionConfigured: !!(s.vision.baseUrl && s.vision.model && s.vision.apiKey), smtpConfigured: SMTP_CONFIGURED } });
  }

  if (p === '/api/checkin' && method === 'POST') {
    const u = a.user; const today = shanghaiDate();
    if (u.lastCheckin === today) return send(res, 400, { error: '今天已经签到过了，明天再来' });
    const y = shanghaiDate(now() - 86400e3);
    u.streak = (u.lastCheckin === y) ? (u.streak || 0) + 1 : 1;
    u.lastCheckin = today;
    const s = db.settings; let gain = s.checkinPoints;
    if (u.streak % 15 === 0) gain += s.streakBonus;
    if (u.streak >= s.unlimitedDays) u.unlimited = true;
    u.points += gain; saveDB();
    return send(res, 200, { ok: true, points: u.points, gained: gain, streak: u.streak, unlimited: !!u.unlimited });
  }

  if (p === '/api/account/delete' && method === 'POST') {
    const b = await readJSON(req);
    if (!verifyPassword(b.password, a.user.passHash)) return send(res, 400, { error: '密码错误' });
    for (const [t, se] of Object.entries(db.sessions)) if (se.userId === a.user.id) delete db.sessions[t];
    for (const [fid, f] of Object.entries(db.files)) if (f.userId === a.user.id) { try { fs.unlinkSync(f.path); } catch (e) {} delete db.files[fid]; }
    delete db.users[a.user.id]; saveDB();
    return send(res, 200, { ok: true });
  }

  // ===== 上传（原始二进制 body）=====
  if (p === '/api/upload' && method === 'POST') {
    const rawName = String(u.searchParams.get('name') || 'file.bin');
    const mime = String(u.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream').slice(0, 100);
    const name = path.basename(rawName).replace(/[^\w\u4e00-\u9fa5.\-() ]/g, '_').slice(-80) || 'file.bin';
    const body = await readBody(req, MAX_UPLOAD);
    if (!body.length) return send(res, 400, { error: '空文件' });
    const fid = uid('f');
    const fp = path.join(UPLOAD_DIR, fid + '_' + name);
    fs.writeFileSync(fp, body);
    db.files[fid] = { id: fid, userId: a.user.id, name, mime, size: body.length, path: fp, createdAt: now() };
    saveDB();
    return send(res, 200, { ok: true, fileId: fid, name, size: body.length, mime });
  }

  // ===== AI 对话 =====
  if (p === '/api/chat' && method === 'POST') {
    if (!a.user.unlimited && a.user.points < 1) return send(res, 400, { error: '积分不足，请到设置里签到（每天 +' + db.settings.checkinPoints + ' 积分）' });
    const b = await readJSON(req);
    const messages = (Array.isArray(b.messages) ? b.messages : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-16).map(m => ({ role: m.role, content: m.content.slice(0, 30000) }));
    if (!messages.length) return send(res, 400, { error: '消息为空' });
    let extra = '';
    for (const link of (Array.isArray(b.links) ? b.links : []).slice(0, 5)) extra += (await fetchLink(link)) + '\n\n';
    for (const fid of (Array.isArray(b.fileIds) ? b.fileIds : []).slice(0, 6)) {
      const f = db.files[fid];
      if (!f || f.userId !== a.user.id) continue;
      extra += (await describeFile(f)) + '\n\n';
    }
    if (extra.trim()) {
      const last = messages[messages.length - 1];
      if (last.role === 'user') last.content = extra + '\n' + last.content; else messages.push({ role: 'user', content: extra });
    }
    const full = [{ role: 'system', content: db.settings.systemPrompt }, ...messages];
    const j = await callDeepSeek(full);
    const reply = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    const st = db.settings;
    const cost = Math.max(1, Math.ceil(reply.length / st.charsPerPoint));
    if (!a.user.unlimited) a.user.points = Math.max(0, a.user.points - cost);
    saveDB();
    return send(res, 200, { reply, cost, points: a.user.points, unlimited: !!a.user.unlimited, usage: j.usage || null });
  }

  // ===== 打包 =====
  if (p === '/api/pack' && method === 'POST') {
    const b = await readJSON(req);
    const files = (Array.isArray(b.files) ? b.files : []).filter(f => f && typeof f.path === 'string' && typeof f.content === 'string').slice(0, 80);
    if (!files.length) return send(res, 400, { error: '没有可打包的文件' });
    const entries = files.map(f => ({ name: safeZipPath(f.path), data: Buffer.from(f.content, 'utf8') }));
    const zip = makeZip(entries);
    const id = crypto.randomBytes(12).toString('hex');
    fs.writeFileSync(path.join(PACK_DIR, id + '.zip'), zip);
    const baseName = String(b.name || 'mod').replace(/[^\w\u4e00-\u9fa5.-]/g, '_').slice(0, 40) || 'mod';
    db.packs[id] = { userId: a.user.id, name: baseName + '.zip', createdAt: now() };
    saveDB();
    return send(res, 200, { ok: true, url: '/api/download/' + id, size: zip.length, name: baseName + '.zip' });
  }

  if (p.startsWith('/api/download/') && method === 'GET') {
    const id = p.slice('/api/download/'.length).replace(/[^a-f0-9]/g, '');
    const pack = db.packs[id];
    if (!pack) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('文件不存在或已过期'); }
    const fp = path.join(PACK_DIR, id + '.zip');
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end('文件不存在'); }
    const data = fs.readFileSync(fp);
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': data.length, 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(pack.name) });
    return res.end(data);
  }

  // ===== 管理后台 =====
  if (p === '/api/admin/login' && method === 'POST') {
    if (!adminIpAllowed(req)) return send(res, 403, { error: '当前 IP（' + clientIp(req) + '）无权访问管理后台' });
    const b = await readJSON(req);
    if (String(b.password || '') !== ADMIN_PASSWORD) return send(res, 401, { error: '管理密码错误' });
    return send(res, 200, { token: ADMIN_TOKEN });
  }
  if (p.startsWith('/api/admin/')) {
    if (!adminIpAllowed(req)) return send(res, 403, { error: '当前 IP（' + clientIp(req) + '）无权访问管理后台' });
    if ((req.headers['x-admin-token'] || '') !== ADMIN_TOKEN) return send(res, 401, { error: '未登录管理后台' });

    if (p === '/api/admin/codes' && method === 'POST') {
      const b = await readJSON(req);
      const minutes = Math.floor(Number(b.minutes));
      if (!(minutes >= 1 && minutes <= 525600)) return send(res, 400, { error: '时长需在 1 ~ 525600 分钟之间' });
      const count = Math.min(Math.max(1, Math.floor(Number(b.count) || 1)), 100);
      const out = [];
      if (b.mode === 'custom') {
        const code = String(b.customCode || '').trim();
        if (!/^[^\s]{3,64}$/.test(code)) return send(res, 400, { error: '自定义卡密需 3-64 位且不含空格' });
        if (db.codes[code]) return send(res, 409, { error: '该卡密已存在' });
        db.codes[code] = { code, minutes, createdAt: now(), createdBy: 'admin', userId: null, deviceId: null, activatedAt: null, expiresAt: null, disabled: false, source: 'admin' };
        out.push(code);
      } else {
        for (let i = 0; i < count; i++) {
          let code; do { code = randomCode(); } while (db.codes[code]);
          db.codes[code] = { code, minutes, createdAt: now(), createdBy: 'admin', userId: null, deviceId: null, activatedAt: null, expiresAt: null, disabled: false, source: 'admin' };
          out.push(code);
        }
      }
      saveDB();
      return send(res, 200, { ok: true, codes: out });
    }
    if (p === '/api/admin/codes' && method === 'GET') {
      const list = Object.values(db.codes).sort((x, y) => y.createdAt - x.createdAt).slice(0, 500).map(c => ({
        code: c.code, minutes: c.minutes, status: codeStatus(c), source: c.source, createdAt: c.createdAt, activatedAt: c.activatedAt, expiresAt: c.expiresAt,
        deviceId: c.deviceId, userId: c.userId, owner: c.userId && db.users[c.userId] ? db.users[c.userId].username : ''
      }));
      return send(res, 200, { codes: list });
    }
    if (p === '/api/admin/codes/disable' && method === 'POST') {
      const b = await readJSON(req);
      const c = db.codes[String(b.code || '').trim()];
      if (!c) return send(res, 404, { error: '卡密不存在' });
      c.disabled = true; saveDB();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/users' && method === 'GET') {
      const list = Object.values(db.users).sort((x, y) => String(y.createdAt).localeCompare(String(x.createdAt))).map(x => ({
        id: x.id, username: x.username, email: x.email, points: x.points, unlimited: !!x.unlimited, streak: x.streak || 0, skipEmailVerify: !!x.skipEmailVerify, banned: !!x.banned, createdAt: x.createdAt, lastCheckin: x.lastCheckin || ''
      }));
      return send(res, 200, { users: list });
    }
    if (p === '/api/admin/users/points' && method === 'POST') {
      const b = await readJSON(req);
      const user = db.users[b.userId];
      if (!user) return send(res, 404, { error: '用户不存在' });
      const delta = Math.floor(Number(b.delta) || 0);
      user.points = Math.max(0, user.points + delta); saveDB();
      return send(res, 200, { ok: true, points: user.points });
    }
    if (p === '/api/admin/users/ban' && method === 'POST') {
      const b = await readJSON(req);
      const user = db.users[b.userId];
      if (!user) return send(res, 404, { error: '用户不存在' });
      user.banned = !!b.banned; saveDB();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/users/unlimited' && method === 'POST') {
      const b = await readJSON(req);
      const user = db.users[b.userId];
      if (!user) return send(res, 404, { error: '用户不存在' });
      user.unlimited = !!b.unlimited; saveDB();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/users/skipverify' && method === 'POST') {
      const b = await readJSON(req); const user = db.users[b.userId];
      if (!user) return send(res, 404, { error: '用户不存在' });
      user.skipEmailVerify = !!b.skip; saveDB();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/users/devices/reset' && method === 'POST') {
      const b = await readJSON(req); const user = db.users[b.userId];
      if (!user) return send(res, 404, { error: '用户不存在' });
      user.devices = []; saveDB();
      return send(res, 200, { ok: true });
    }
    if (p === '/api/admin/users/kick' && method === 'POST') {
      const b = await readJSON(req);
      let n = 0;
      for (const [t, se] of Object.entries(db.sessions)) if (se.userId === b.userId) { delete db.sessions[t]; n++; }
      saveDB();
      return send(res, 200, { ok: true, kicked: n });
    }
    if (p === '/api/admin/maintenance' && method === 'POST') {
      const b = await readJSON(req);
      db.settings.maintenance = { on: !!b.on, message: String(b.message || '系统维护中，请稍后再试').slice(0, 300) };
      saveDB();
      return send(res, 200, { ok: true, maintenance: db.settings.maintenance });
    }
    if (p === '/api/admin/settings' && method === 'GET') {
      const s = JSON.parse(JSON.stringify(db.settings));
      s.vision.apiKey = s.vision.apiKey ? '********' : '';
      return send(res, 200, { settings: s });
    }
    if (p === '/api/admin/settings' && method === 'POST') {
      const b = await readJSON(req);
      const s = db.settings;
      if (typeof b.systemPrompt === 'string' && b.systemPrompt.trim()) s.systemPrompt = b.systemPrompt.slice(0, 20000);
      if (typeof b.publishVersion === 'string') {
        const v = b.publishVersion.trim();
        if (!/^\d+(\.\d+){0,3}$/.test(v)) return send(res, 400, { error: '版本号格式不正确，例如 1.0.1' });
        s.latestVersion = v; s.minVersion = v;
      }
      if (typeof b.minVersion === 'string') {
        const v = b.minVersion.trim();
        if (!/^\d+(\.\d+){0,3}$/.test(v)) return send(res, 400, { error: '最低版本号格式不正确，例如 1.0.1' });
        s.minVersion = v;
        if (cmpVer(s.latestVersion, s.minVersion) < 0) s.latestVersion = s.minVersion;
      }
      if (typeof b.updateUrl === 'string') s.updateUrl = b.updateUrl.trim().slice(0, 500);
      if (typeof b.updateNote === 'string') s.updateNote = b.updateNote.slice(0, 2000);
      if (b.checkinPoints !== undefined) s.checkinPoints = Math.min(1000, Math.max(0, Math.floor(Number(b.checkinPoints) || 0)));
      if (b.charsPerPoint !== undefined) s.charsPerPoint = Math.min(100000, Math.max(100, Math.floor(Number(b.charsPerPoint) || 1000)));
      if (b.streakBonus !== undefined) s.streakBonus = Math.min(100000, Math.max(0, Math.floor(Number(b.streakBonus) || 0)));
      if (b.unlimitedDays !== undefined) s.unlimitedDays = Math.min(3650, Math.max(1, Math.floor(Number(b.unlimitedDays) || 30)));
      if (b.pointsPerHour !== undefined) s.pointsPerHour = Math.min(100000, Math.max(1, Math.floor(Number(b.pointsPerHour) || 20)));
      if (b.redeemMinutes !== undefined) s.redeemMinutes = Math.min(525600, Math.max(1, Math.floor(Number(b.redeemMinutes) || 60)));
      if (b.vision && typeof b.vision === 'object') {
        if (typeof b.vision.baseUrl === 'string') s.vision.baseUrl = b.vision.baseUrl.trim().slice(0, 200);
        if (typeof b.vision.model === 'string') s.vision.model = b.vision.model.trim().slice(0, 100);
        if (typeof b.vision.apiKey === 'string' && b.vision.apiKey !== '********') s.vision.apiKey = b.vision.apiKey.trim().slice(0, 200);
      }
      saveDB();
      return send(res, 200, { ok: true });
    }
  }

  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: '接口不存在' }));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    const status = e.status || 500;
    if (!res.headersSent) send(res, status, { error: e.message || '服务器错误' });
    else try { res.end(); } catch (_) {}
  });
});
server.listen(PORT, HOST, () => {
  console.log('[MC 模组 AI 工坊] 已启动: http://localhost:' + PORT + '  管理后台: http://localhost:' + PORT + '/admin');
  console.log('发信邮箱: ' + (SMTP_CONFIGURED ? SMTP_HOST + ':' + SMTP_PORT + ' (' + SMTP_FROM + ')' : '未配置（注册/新设备登录暂用人机验证）'));
  console.log('AI 接口: ' + DEEPSEEK_BASE + '  模型: ' + DEEPSEEK_MODEL + '  Key: ' + (DEEPSEEK_API_KEY ? '已配置' : '未配置（请在 .env 设置 DEEPSEEK_API_KEY）'));
});
