import pool from './db.js';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { assertAppendOnly } from './db-safety.js';

// 🔒 启动自检（最后一道防线）：扫描本文件自身源码，若发现任何会修改/删除已有数据的
//    SQL 关键字（DELETE/UPDATE/ALTER/DROP/TRUNCATE/REPLACE），立即拒绝运行。
//    不要移除或削弱这段自检——它是防止后续改动意外引入破坏性操作的保障。
try {
  assertAppendOnly(fs.readFileSync(fileURLToPath(import.meta.url), 'utf-8'), 'import-json.js');
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

// 用法: node import-json.js <path-to-json>
//
// ⚠️  本脚本为「纯追加」模式，绝不修改或删除任何现有数据：
//     - 不会执行 DELETE / UPDATE / ALTER / DROP / TRUNCATE
//     - 不会修改数据库连接配置（DATABASE_URL 等）
//     - 仅对「尚不存在」的维度（剧团/城市/场地/类型）执行 INSERT ON CONFLICT DO NOTHING
//       （只新增，不改动已有行）
//     - 仅向 events 表 INSERT 新行；与已有记录完全重复的会被跳过
//     - 全部写入在单个事务中，出错自动 ROLLBACK，不会留下半截数据
//
// 支持两种 JSON 结构:
//   1) 按日期分组 (同 data.js):
//      { "2025-04-01": [ { type, troupe, city, location, content, details? } ] }
//   2) 扁平数组:
//      [ { date, type, troupe, city, location, content, details? } ]

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MIN_DATE = '2025-01-01';
const MAX_DATE = '2035-12-31';

function parseArgs() {
  const args = process.argv.slice(2);
  const filePath = args.find(a => !a.startsWith('--'));
  return { filePath };
}

// 把任意结构的 JSON 归一化为扁平数组
function normalizeEvents(json) {
  const out = [];
  if (Array.isArray(json)) {
    for (const ev of json) out.push(ev);
  } else if (json && typeof json === 'object') {
    for (const [date, events] of Object.entries(json)) {
      if (!Array.isArray(events)) continue;
      for (const ev of events) out.push({ ...ev, date });
    }
  }
  return out;
}

// 校验单条记录，返回 { ok, reason? }
function validate(ev) {
  if (!ev.date || !DATE_RE.test(String(ev.date))) return { ok: false, reason: 'invalid date' };
  if (ev.date < MIN_DATE || ev.date > MAX_DATE) return { ok: false, reason: 'out of range' };
  if (!ev.type || !String(ev.type).trim()) return { ok: false, reason: 'missing type' };
  if (!ev.troupe || !String(ev.troupe).trim()) return { ok: false, reason: 'missing troupe' };
  if (!ev.city || !String(ev.city).trim()) return { ok: false, reason: 'missing city' };
  if (!ev.location || !String(ev.location).trim()) return { ok: false, reason: 'missing location' };
  if (!ev.content || !String(ev.content).trim()) return { ok: false, reason: 'missing content' };
  if (String(ev.content).length > 500) return { ok: false, reason: 'content > 500 chars' };
  return { ok: true };
}

async function resolveIds(client, { type, troupe, city, location }) {
  const typeId = (await client.query(
    `INSERT INTO event_types(name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id`,
    [type]
  )).rows[0]?.id || (await client.query('SELECT id FROM event_types WHERE name=$1', [type])).rows[0].id;

  const troupeId = (await client.query(
    `INSERT INTO troupes(name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id`,
    [troupe]
  )).rows[0]?.id || (await client.query('SELECT id FROM troupes WHERE name=$1', [troupe])).rows[0].id;

  const cityId = (await client.query(
    `INSERT INTO cities(name) VALUES ($1) ON CONFLICT (name) DO NOTHING RETURNING id`,
    [city]
  )).rows[0]?.id || (await client.query('SELECT id FROM cities WHERE name=$1', [city])).rows[0].id;

  const locationId = (await client.query(
    `INSERT INTO locations(city_id, name) VALUES ($1, $2) ON CONFLICT (city_id, name) DO NOTHING RETURNING id`,
    [cityId, location]
  )).rows[0]?.id || (await client.query('SELECT id FROM locations WHERE city_id=$1 AND name=$2', [cityId, location])).rows[0].id;

  return { typeId, troupeId, cityId, locationId };
}

// 用 (date,type,troupe,city,location,content) 作为自然键去重
function signature(r) {
  return `${r.date}|${r.type_id}|${r.troupe_id}|${r.city_id}|${r.location_id}|${r.content}`;
}

// 只读预检：确认导入所需的列已存在。缺失则直接中止，绝不 ALTER 改表。
async function verifySchema() {
  const required = [
    { table: 'events', column: 'details' },
    { table: 'troupes', column: 'color' },
  ];
  const missing = [];
  for (const { table, column } of required) {
    const r = await pool.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name=$1 AND column_name=$2`,
      [table, column]
    );
    if (r.rows.length === 0) missing.push(`${table}.${column}`);
  }
  return missing;
}

async function main() {
  const { filePath } = parseArgs();

  if (!filePath) {
    console.error('用法: node import-json.js <json文件路径>');
    process.exit(1);
  }

  // 读取并解析 JSON
  let raw;
  try {
    const fs = await import('fs');
    raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    console.error(`❌ 读取/解析 JSON 失败: ${err.message}`);
    process.exit(1);
  }

  const events = normalizeEvents(raw);
  console.log(`📥 解析到 ${events.length} 条记录\n`);

  // 只读 schema 预检：缺列则中止，绝不 ALTER 改表
  console.log('🔍 只读检查数据库 schema（不会做任何修改）...');
  const missing = await verifySchema();
  if (missing.length) {
    console.error(`❌ 缺少必需列: ${missing.join(', ')}`);
    console.error('   请先运行一次 `npm run dev` 让 server 的 autoMigrate 补齐列，或运行 `npm run migrate` 重建表结构，再执行导入。');
    await pool.end();
    process.exit(1);
  }
  console.log('   ✅ schema 检查通过（events.details、troupes.color 均存在）\n');

  const client = await pool.connect();
  try {
    await client.query("SET timezone = 'Asia/Shanghai'");
    await client.query('BEGIN');

    // 拉取已有签名用于去重（只读，不修改任何数据）
    // date::text 确保得到 'YYYY-MM-DD' 字符串，与输入签名一致（pg 默认会把 DATE 解析成 Date 对象）
    const existing = await client.query(`
      SELECT date::text AS date, type_id, troupe_id, city_id, location_id, content
      FROM events
    `);
    const seen = new Set(existing.rows.map(signature));
    console.log(`🔍 数据库现有 ${seen.size} 条记录，开始比对去重...\n`);

    // 预解析维度 id（合并同名字段，减少查询）
    const idCache = new Map(); // key: `${type}||${troupe}||${city}||${location}`
    async function getIds(type, troupe, city, location) {
      const key = `${type}||${troupe}||${city}||${location}`;
      if (idCache.has(key)) return idCache.get(key);
      const ids = await resolveIds(client, { type, troupe, city, location });
      idCache.set(key, ids);
      return ids;
    }

    const inserted = [];
    const skippedDupe = [];
    const skippedInvalid = [];

    const insertSQL = `
      INSERT INTO events (date, type_id, troupe_id, city_id, location_id, content, details)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `;

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const check = validate(ev);
      if (!check.ok) {
        skippedInvalid.push({ index: i, ...ev, reason: check.reason });
        continue;
      }

      const type = String(ev.type).trim();
      const troupe = String(ev.troupe).trim();
      const city = String(ev.city).trim();
      const location = String(ev.location).trim();
      const content = String(ev.content).trim();
      const details = ev.details ? String(ev.details) : null;

      const ids = await getIds(type, troupe, city, location);
      const sig = `${ev.date}|${ids.typeId}|${ids.troupeId}|${ids.cityId}|${ids.locationId}|${content}`;

      if (seen.has(sig)) {
        skippedDupe.push({ index: i, date: ev.date, troupe, content });
        continue;
      }

      await client.query(insertSQL, [ev.date, ids.typeId, ids.troupeId, ids.cityId, ids.locationId, content, details]);
      seen.add(sig);
      inserted.push({ index: i, date: ev.date, troupe, content });

      if (inserted.length % 10 === 0) {
        console.log(`   ⏳ 已导入 ${inserted.length} 条...`);
      }
    }

    await client.query('COMMIT');

    // 汇总
    console.log('\n✅ 导入完成!');
    console.log(`   📥 新增: ${inserted.length} 条`);
    console.log(`   ⏭️  跳过重复: ${skippedDupe.length} 条`);
    console.log(`   ⚠️  跳过无效: ${skippedInvalid.length} 条`);

    if (skippedDupe.length) {
      console.log('\n   重复记录示例 (前 5 条):');
      for (const r of skippedDupe.slice(0, 5)) {
        console.log(`     - [${r.date}] ${r.troupe} / ${r.content}`);
      }
    }
    if (skippedInvalid.length) {
      console.log('\n   无效记录示例 (前 10 条):');
      for (const r of skippedInvalid.slice(0, 10)) {
        console.log(`     - #${r.index} [${r.date || '?'}] reason=${r.reason} troupe=${r.troupe || '?'} content=${r.content || '?'}`);
      }
    }

    // 统计
    const stats = await client.query(`
      SELECT COUNT(*) AS total FROM events
    `);
    console.log(`\n📊 当前数据库总演出数: ${stats.rows[0].total}`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('\n❌ 导入失败 (已回滚):', error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

main();
