// verify-import-safety.js
// 用法:
//   node verify-import-safety.js            # 静态扫描 import-json.js 是否含破坏性 SQL
//   node verify-import-safety.js --live     # 额外对线上库做一次「重复数据」实跑，断言现存数据不被改动
//
// 退出码: 0 = 全部通过; 1 = 发现违规。可接入 CI 或在导入前手动运行。

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execSync } from 'child_process';
import { assertAppendOnly, scanForbidden } from './db-safety.js';
import pool from './db.js';

const BACKEND = path.dirname(fileURLToPath(import.meta.url));
const IMPORT_SCRIPT = path.join(BACKEND, 'import-json.js');
const LIVE = process.argv.includes('--live');

let failed = false;
function fail(msg) { console.error('❌ ' + msg); failed = true; }
function ok(msg) { console.log('✅ ' + msg); }

async function staticScan() {
  console.log('\n[1/2] 静态扫描 import-json.js ...');
  const src = fs.readFileSync(IMPORT_SCRIPT, 'utf-8');
  const findings = scanForbidden(src);
  if (findings.length > 0) {
    fail('检测到破坏性 SQL 关键字:');
    for (const f of findings) console.error(`   line ${f.line} [${f.layer}] ${f.keyword}: ${f.snippet}`);
    return;
  }
  // 双重保险：assertAppendOnly 抛异常则视为失败
  try {
    assertAppendOnly(src, 'import-json.js');
    ok('import-json.js 未检测到任何 DELETE/UPDATE/ALTER/DROP/TRUNCATE/REPLACE（纯追加）');
  } catch (e) {
    fail(e.message);
  }
}

async function liveDryRun() {
  console.log('\n[2/2] 线上库实跑验证（重复数据应被全部跳过，count 不变）...');
  if (!process.env.DATABASE_URL) {
    fail('未检测到 DATABASE_URL（缺少 backend/.env），跳过 --live 验证');
    return;
  }

  const count = async () => parseInt((await pool.query('SELECT COUNT(*) c FROM events')).rows[0].c, 10);
  const before = await count();

  // 取一条已有记录，构造完全重复的输入
  const row = (await pool.query(`
    SELECT e.date::text AS date, et.name AS type, t.name AS troupe,
           c.name AS city, l.name AS location, e.content
    FROM events e
    JOIN event_types et ON e.type_id = et.id
    JOIN troupes t ON e.troupe_id = t.id
    JOIN cities c ON e.city_id = c.id
    JOIN locations l ON e.location_id = l.id
    LIMIT 1
  `)).rows[0];

  if (!row) {
    console.log('   ⚠️  数据库为空，无法构造重复样本，跳过 --live 验证');
    return;
  }

  const tmp = path.join(os.tmpdir(), `dup-test-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify([row, row], null, 2));

  try {
    const out = execSync(`node import-json.js ${tmp}`, { cwd: BACKEND, encoding: 'utf-8' });
    console.log(out.split('\n').filter(l => /新增|跳过重复|当前数据库总演出数/.test(l)).map(l => '   ' + l).join('\n'));
  } catch (e) {
    fail('import-json.js 运行出错: ' + e.message);
    return;
  } finally {
    fs.rmSync(tmp, { force: true });
  }

  const after = await count();
  if (before === after) {
    ok(`线上库数据未发生变化：导入前 ${before} 条 = 导入后 ${after} 条`);
  } else {
    fail(`线上库 count 发生变化：导入前 ${before} → 导入后 ${after}（说明存在非追加写入！）`);
  }
}

async function main() {
  console.log('🔒 数据库导入安全检查');
  await staticScan();
  if (LIVE) await liveDryRun();
  else console.log('\nℹ️  跳过线上库实跑（加 --live 可验证现存数据不被改动）');
  await pool.end();
  console.log('');
  if (failed) {
    console.error('❌ 安全检查未通过，请修复后再导入。');
    process.exit(1);
  }
  console.log('🎉 全部安全检查通过。');
}

main().catch(e => { console.error('验证脚本异常:', e); process.exit(1); });
