// db-safety.js
// 静态扫描工具：检测「会修改/删除已有数据或表结构」的 SQL。
// 用于保证 import-json.js（以及任何被纳入扫描的脚本）始终保持纯追加（append-only）。
//
// 设计原则：宁可误报（中止执行，安全方向），不可漏报（放过破坏性操作）。
//
// 检测策略（两层，互为补充）：
//   Layer B — 查询执行上下文：含 pool.query / client.query / .query( 的行里出现破坏性关键字
//              （覆盖内联 SQL 与字符串拼接 SQL，即使关键字在引号里也能抓到）。
//   Layer C — 可疑 SQL 字符串：任何引号字符串（单/双/反引号，含赋值给变量的 SQL）若同时包含
//              「破坏性关键字」+「SQL 指示词」(FROM/WHERE/SET/TABLE/INTO/VALUES/JOIN/...) 则告警。
//              普通消息字符串（如 "deleted"）因不含 SQL 指示词，不会误报。

export const FORBIDDEN = ['DELETE', 'UPDATE', 'ALTER', 'DROP', 'TRUNCATE', 'REPLACE'];
export const SQL_INDICATORS = [
  'FROM', 'TABLE', 'INTO', 'SET', 'WHERE', 'VALUES', 'JOIN',
  'COLUMN', 'CONSTRAINT', 'INDEX', 'DATABASE', 'SCHEMA',
];
const FORBIDDEN_RE = new RegExp(`\\b(${FORBIDDEN.join('|')})\\b`, 'i'); // 不含 g，用于 .match/test
const forbRe = () => new RegExp(`\\b(${FORBIDDEN.join('|')})\\b`, 'gi');

// 移除 // 行注释 与 /* */ 块注释；保留换行以维持行号。
function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// 提取所有引号字符串（单/双/反引号），返回 [{text, line}]，处理转义。
function extractQuotedStrings(src) {
  const out = [];
  let i = 0;
  const n = src.length;
  let line = 1;
  while (i < n) {
    const c = src[i];
    if (c === '\n') { line++; i++; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      const startLine = line;
      i++;
      let text = '';
      while (i < n) {
        if (src[i] === '\n') line++;
        if (src[i] === '\\') { text += src[i] + (src[i + 1] || ''); i += 2; continue; }
        if (src[i] === quote) { i++; break; }
        text += src[i]; i++;
      }
      out.push({ text, line: startLine });
      continue;
    }
    i++;
  }
  return out;
}

// 返回发现的破坏性 SQL：[{keyword, line, layer, snippet}]
export function scanForbidden(src) {
  const findings = [];
  const commentStripped = stripComments(src);

  // Layer B：查询执行上下文（行内含 query 调用 且 出现破坏性关键字）
  commentStripped.split('\n').forEach((line, idx) => {
    if (!/(pool\.query|client\.query|\.query\s*\()/.test(line)) return;
    let m;
    const re = forbRe();
    while ((m = re.exec(line)) !== null) {
      findings.push({
        keyword: m[0].toUpperCase(),
        line: idx + 1,
        layer: 'B(query-exec-context)',
        snippet: line.trim().slice(0, 120),
      });
    }
  });

  // Layer C：可疑 SQL 字符串（破坏性关键字 + SQL 指示词 同时出现）
  for (const { text, line } of extractQuotedStrings(commentStripped)) {
    const fm = text.match(forbRe());
    if (!fm) continue;
    const hasIndicator = SQL_INDICATORS.some(ind =>
      new RegExp(`\\b${ind}\\b`, 'i').test(text)
    );
    if (hasIndicator) {
      findings.push({
        keyword: fm[0].toUpperCase(),
        line,
        layer: 'C(suspicious-SQL-string)',
        snippet: text.trim().slice(0, 120),
      });
    }
  }

  // 去重（同一行同一关键字可能被 B/C 同时命中）
  const seen = new Set();
  return findings.filter(f => {
    const key = `${f.line}:${f.keyword}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function assertAppendOnly(src, label) {
  const findings = scanForbidden(src);
  if (findings.length > 0) {
    const detail = findings
      .map(f => `  line ${f.line} [${f.layer}] ${f.keyword}: ${f.snippet}`)
      .join('\n');
    throw new Error(
      `\n❌ SAFETY CHECK FAILED for "${label}": forbidden executable keyword(s) detected:\n${detail}\n\n` +
      `This file must remain append-only. Remove the destructive operation — do NOT weaken or remove this safety check.`
    );
  }
  return true;
}
