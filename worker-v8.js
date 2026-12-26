// Cloudflare Worker + D1: 保留原 GitHub Pages 網址的即時資料 API。
// 綁定 D1 名稱 DB，並建立 Worker Secret：UPLOAD_TOKEN。
// 注意：本 Worker 只儲存與讀取排行榜；資料抓取在 GitHub Actions 進行。

const MEMBERS = new Set([
  'SeoYeon','HyeRin','JiWoo','ChaeYeon','YooYeon','SooMin',
  'NaKyoung','YuBin','Kaede','DaHyun','Kotone','YeonJi',
  'Nien','SoHyun','Xinyu','Mayu','Lynn','JooBin',
  'HaYeon','ShiOn','ChaeWon','Sullin','SeoAh','JiYeon'
]);
const CHECKPOINT = 'Divine02:__v8_checkpoint';
const ALLOWED_ORIGIN = 'https://lettuce1209.github.io';

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Vary': 'Origin',
      'Cache-Control': 'no-store',
      ...extra
    }
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Max-Age': '3600',
          'Vary': 'Origin'
        }
      });
    }
    if (!env.DB) return json({error:'D1 資料庫尚未綁定，請設定 DB。'}, 503);

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ok:true, service:'divine02-live'});
    }
    if (request.method === 'GET' && url.pathname === '/api/member') {
      const member = url.searchParams.get('name');
      if (!MEMBERS.has(member)) return json({error:'未知的成員'}, 400);
      const result = await env.DB.prepare(
        'SELECT payload, checked_at FROM rankings WHERE member = ?'
      ).bind('Divine02:' + member).first();
      if (!result) return json({member, entry:null});
      try {
        return json({member, entry:JSON.parse(result.payload)});
      } catch {
        return json({error:'資料庫內容格式錯誤'}, 500);
      }
    }
    // V8: one consistent read of the checkpoint and all 24 member rows.
    if (url.pathname === '/api/v8/state' || url.pathname === '/api/v8/commit') {
      if (!env.UPLOAD_TOKEN) return json({error:'尚未設定 UPLOAD_TOKEN'}, 503);
      if (request.headers.get('Authorization') !== `Bearer ${env.UPLOAD_TOKEN}`) return json({error:'未授權'}, 401);
      if (request.method === 'GET' && url.pathname === '/api/v8/state') {
        const result = await env.DB.prepare("SELECT member, checked_at, payload FROM rankings WHERE member LIKE 'Divine02:%'").all();
        const members = {}, versions = {};
        let checkpoint = null;
        for (const row of result.results) {
          if (row.member === CHECKPOINT) checkpoint = JSON.parse(row.payload);
          else if (MEMBERS.has(row.member.slice(9))) {
            const m = row.member.slice(9);
            members[m] = JSON.parse(row.payload);
            versions[m] = row.checked_at;
          }
        }
        return json({checkpoint, members, versions});
      }
      if (request.method !== 'POST' || url.pathname !== '/api/v8/commit') return json({error:'方法不支援'},405);
      const raw = await request.text();
      if (new TextEncoder().encode(raw).byteLength > 10000000) return json({error:'資料過大'},413);
      let data;
      try { data = JSON.parse(raw); } catch { return json({error:'無效 JSON'},400); }
      const {expectedRevision, versions, watermark, groups, slugs, members} = data || {};
      const count = Array.isArray(groups) ? ({a:8,'a,b':16,'a,b,c':20}[groups.join(',')]) : undefined;
      const t = Date.parse(watermark);
      if (!(expectedRevision === null || typeof expectedRevision === 'string') || !count ||
          !Number.isFinite(t) || t > Date.now()+60000 || !members || Object.keys(members).length !== MEMBERS.size ||
          !versions || Object.keys(versions).length !== MEMBERS.size || !slugs || Object.keys(slugs).length !== MEMBERS.size*count) return json({error:'V8 基準格式不正確'},400);
      const checkedAt = new Date(t).toISOString();
      const slots = new Set();
      for (const [slug, pair] of Object.entries(slugs)) {
        if (!slug || !Array.isArray(pair) || pair.length !== 2 || !MEMBERS.has(pair[0]) || !Number.isInteger(pair[1]) || pair[1]<101 || pair[1]>100+count) return json({error:'卡片索引錯誤'},400);
        slots.add(pair.join(':'));
      }
      if (slots.size !== MEMBERS.size*count) return json({error:'卡片索引重複'},400);
      const entries = [];
      for (const m of MEMBERS) {
        const e = members[m];
        if (!e || typeof versions[m] !== 'string' || e.season !== 'Divine02' || e.collectionsVerified !== count ||
            JSON.stringify(e.activeGroups) !== JSON.stringify(groups) || Date.parse(e.checkedAt) !== t || !Array.isArray(e.rows)) return json({error:'成員資料不完整: '+m},400);
        const seen = new Set();
        for (const row of e.rows) {
          if (!row || !/^0x[0-9a-f]{40}$/.test(row.address) || seen.has(row.address) ||
              !['a','b','c'].every(g => Number.isSafeInteger(row[g]) && row[g]>=0 && (groups.includes(g)||row[g]===0)) ||
              !Number.isSafeInteger(row.total) || row.total<=0 || row.total!==row.a+row.b+row.c) return json({error:'持有者資料錯誤: '+m},400);
          seen.add(row.address);
        }
        const payload = JSON.stringify({...e, checkedAt});
        if (new TextEncoder().encode(payload).byteLength > 1800000) return json({error:'成員資料過大: '+m},413);
        entries.push([m,payload]);
      }
      const revision = crypto.randomUUID();
      const now = new Date().toISOString();
      const checkpoint = JSON.stringify({revision, watermark:checkedAt, groups, slugs});
      // First statement is a compare-and-swap guard. The remaining writes are
      // conditional on this request's unique revision. D1 batch is atomic.
      const guard = env.DB.prepare(`
        INSERT INTO rankings(member,checked_at,payload,received_at)
        SELECT ?,?,?,?
        WHERE (SELECT json_extract(payload,'$.revision') FROM rankings WHERE member=?) IS ?
          AND (SELECT COUNT(*) FROM rankings WHERE member LIKE 'Divine02:%' AND member<>?)=24
          AND NOT EXISTS (
            SELECT 1 FROM rankings WHERE member LIKE 'Divine02:%' AND member<>?
              AND (checked_at IS NOT json_extract(?, '$.' || substr(member,10))
                OR checked_at >= ? OR json_extract(payload,'$.collectionsVerified') > ?)
          )
        ON CONFLICT(member) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload,received_at=excluded.received_at
      `).bind(CHECKPOINT,checkedAt,checkpoint,now,CHECKPOINT,expectedRevision,CHECKPOINT,CHECKPOINT,JSON.stringify(versions),checkedAt,count);
      const writes = entries.map(([m,payload]) => env.DB.prepare(`
        INSERT INTO rankings(member,checked_at,payload,received_at)
        SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM rankings WHERE member=? AND json_extract(payload,'$.revision')=?)
        ON CONFLICT(member) DO UPDATE SET checked_at=excluded.checked_at,payload=excluded.payload,received_at=excluded.received_at
      `).bind('Divine02:'+m,checkedAt,payload,now,CHECKPOINT,revision));
      const results = await env.DB.batch([guard,...writes]);
      if (!results[0].meta?.changes) return json({error:'基準已變動、時間過舊或組別縮減；未發布'},409);
      return json({ok:true,revision,checkedAt,members:MEMBERS.size});
    }
    if (request.method === 'POST' && url.pathname === '/api/update') {
      if (!env.UPLOAD_TOKEN) return json({error:'尚未設定 UPLOAD_TOKEN'}, 503);
      const token = request.headers.get('Authorization') || '';
      if (token !== `Bearer ${env.UPLOAD_TOKEN}`) return json({error:'未授權'}, 401);
      const length = Number(request.headers.get('Content-Length') || 0);
      if (length > 1800000) return json({error:'排行榜資料超過 1.8 MB，需改用分批儲存'}, 413);
      let data;
      try { data = await request.json(); } catch { return json({error:'無效 JSON'}, 400); }
      const {member, entry} = data || {};
      if (!MEMBERS.has(member) || !entry || !Array.isArray(entry.rows) ||
          !Number.isFinite(Date.parse(entry.checkedAt)) ||
          entry.season !== 'Divine02' ||
          !Array.isArray(entry.activeGroups) ||
          ({a:8, 'a,b':16, 'a,b,c':20}[entry.activeGroups.join(',')] !== entry.collectionsVerified) ||
          ![8,16,20].includes(entry.collectionsVerified)) {
        return json({error:'Divine02 資料格式或完整組別驗證不正確'}, 400);
      }
      const checkedAt = new Date(entry.checkedAt).toISOString();
      const payload = JSON.stringify(entry);
      if (new TextEncoder().encode(payload).byteLength > 1800000) {
        return json({error:'排行榜資料超過 1.8 MB，需改用分批儲存'}, 413);
      }
      const now = new Date().toISOString();
      const write = await env.DB.prepare(`
        INSERT INTO rankings (member, checked_at, payload, received_at)
        SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM rankings WHERE member = 'Divine02:__v8_checkpoint')
        ON CONFLICT(member) DO UPDATE SET
          checked_at = excluded.checked_at,
          payload = excluded.payload,
          received_at = excluded.received_at
        WHERE excluded.checked_at > rankings.checked_at
          AND json_extract(excluded.payload, '$.collectionsVerified') >= json_extract(rankings.payload, '$.collectionsVerified')
      `).bind('Divine02:' + member, checkedAt, payload, now).run();
      if (!write.meta?.changes) return json({error:'拒絕較舊或組別縮減的資料'}, 409);
      return json({ok:true, member, checkedAt});
    }
    return json({error:'找不到路徑'}, 404);
  },
  async scheduled(controller, env, ctx) {
    // 免費 Cloudflare Cron Trigger 依既有 Cron Trigger 呼叫；測試通過前維持 false。
    if (env.ENABLE_V8_SCHEDULE !== 'true') {
      console.log('排程尚未啟用（ENABLE_V8_SCHEDULE != true）');
      return;
    }
    if (!env.GH_TOKEN) throw new Error('請設定 GH_TOKEN Worker Secret');
    ctx.waitUntil((async () => {
      const response = await fetch(
        'https://api.github.com/repos/lettuce1209/triples-divine02-ranking/actions/workflows/update_v8.yml/dispatches',
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${env.GH_TOKEN}`,
            'Accept': 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'divine02-live-scheduler/1.0'
          },
          body: JSON.stringify({ref:'main', inputs:{scope:'incremental'}})
        }
      );
      if (response.status !== 204) {
        throw new Error(`GitHub workflow_dispatch 失敗：HTTP ${response.status} ${await response.text()}`);
      }
      console.log('已通知 GitHub 啟動新一輪 24 位成員更新');
    })());
  }
};
