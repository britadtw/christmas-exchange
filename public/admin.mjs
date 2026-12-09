import {games, tasks} from './games.mjs';

const byId = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
const fmtInt = n => Number(n || 0).toLocaleString('zh-Hant');
const pct = (num, den) => den > 0 ? Math.round((num / den) * 1000) / 10 + '%' : '0%';

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1048576).toFixed(1) + ' MB';
}

function fmtDuration(sec) {
  if (sec < 60) return sec + ' 秒';
  if (sec < 3600) return Math.floor(sec / 60) + ' 分鐘';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h < 24) return `${h} 小時 ${m} 分`;
  const d = Math.floor(h / 24);
  return `${d} 天 ${h % 24} 小時`;
}

function fmtIdle(sec) {
  if (sec <= 3) return '剛剛';
  if (sec < 60) return sec + ' 秒前';
  if (sec < 3600) return Math.floor(sec / 60) + ' 分鐘前';
  if (sec < 86400) return Math.floor(sec / 3600) + ' 小時前';
  return Math.floor(sec / 86400) + ' 天前';
}

let latestStats = null;
let roomFilter = 'all';
let trendMode = '24h';
let selectedBucketIndex = -1;
let funnelRange = 'days30';
let loading = false;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: body ? {'Content-Type': 'application/json'} : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || '請求失敗'), {status: res.status});
  return data;
}

function showLogin(errorText = '') {
  byId('dashView').hidden = true;
  byId('logoutBtn').hidden = true;
  byId('loginView').hidden = false;
  const err = byId('loginError');
  err.hidden = !errorText;
  err.textContent = errorText;
  byId('passwordInput').focus();
}

function showDash() {
  byId('loginView').hidden = true;
  byId('dashView').hidden = false;
  byId('logoutBtn').hidden = false;
}

function renderDeployBanner(deployStatus, serverTime) {
  const banner = byId('deployBanner');
  banner.className = 'deploy-banner ' + (deployStatus.level || 'safe');
  byId('deployLabel').textContent = deployStatus.label;
  byId('deployDetail').textContent = deployStatus.detail;
  byId('updatedAt').textContent = '更新於 ' + new Date(serverTime).toLocaleTimeString('zh-Hant', {hour12: false});
}

function renderKpis(stats) {
  const {realtime, today, allTime} = stats;
  const cards = [
    {
      label: '🟢 目前在線玩家',
      value: fmtInt(realtime.onlinePlayers),
      accent: realtime.onlinePlayers > 0,
      sub: `活躍房間 ${fmtInt(realtime.activeRooms)} 間 · 資料庫保留 ${fmtInt(realtime.storedRooms)} 間`
    },
    {
      label: '👥 今日不重複訪客 (UV)',
      value: fmtInt(today.uv),
      sub: `總瀏覽 ${fmtInt(today.pv)} PV · 邀請進站 ${fmtInt(today.invitePv)} · QR ${fmtInt(today.qrLoads)}`
    },
    {
      label: '🏠 今日開房 → 成局',
      value: `${fmtInt(today.roomsCreated)} → ${fmtInt(today.gamesStarted)}`,
      sub: `滿 4 人正式開局率 ${pct(today.gamesStarted, today.roomsCreated)}`
    },
    {
      label: '🎉 今日完賽場次',
      value: fmtInt(today.gamesFinished),
      sub: `今日參與 ${fmtInt(today.playersParticipated)} 人次 · 續玩 ${fmtInt(today.replays)} 場`
    },
    {
      label: '🏆 歷史累計完賽',
      value: fmtInt(allTime.gamesFinished),
      sub: `累計服務 ${fmtInt(allTime.playersParticipated)} 人次 · 開房 ${fmtInt(allTime.roomsCreated)} 間`
    },
    {
      label: '⚡ API 速率與延遲',
      value: `${realtime.rpm} /分`,
      sub: `平均 ${realtime.avgLatencyMs}ms · P95 ${realtime.p95LatencyMs}ms · 5xx: ${realtime.errors5xx60m}`
    }
  ];

  byId('kpiGrid').innerHTML = cards.map(c => `
    <div class="card kpi-card">
      <span class="kpi-label">${esc(c.label)}</span>
      <strong class="kpi-value mono${c.accent ? ' live-accent' : ''}">${esc(c.value)}</strong>
      <span class="kpi-sub">${esc(c.sub)}</span>
    </div>
  `).join('');
}

function phaseText(r) {
  const taskName = r.task && tasks[r.task] ? ' · ' + tasks[r.task][0] : '';
  if (r.phase === 'lobby') return '等待室集結中';
  if (r.phase === 'playing') {
    const rem = r.remainingSec !== null ? ` · 剩 ${r.remainingSec}s` : '';
    return `第 ${r.round}/${r.roundsTotal} 輪作答中${taskName}${rem}`;
  }
  if (r.phase === 'reveal') return `第 ${r.round}/${r.roundsTotal} 輪揭曉中${taskName}`;
  if (r.phase === 'done') return '已結算完成';
  return r.phase;
}

function renderLiveRooms(stats) {
  const rooms = stats.liveRooms || [];
  const counts = {
    all: rooms.length,
    active: rooms.filter(r => r.phase === 'playing' || r.phase === 'reveal').length,
    lobby: rooms.filter(r => r.phase === 'lobby').length,
    done: rooms.filter(r => r.phase === 'done').length
  };
  const labels = {all: '全部', active: '進行中', lobby: '等待室', done: '已結算'};
  for (const btn of byId('roomFilters').querySelectorAll('button')) {
    const key = btn.dataset.roomFilter;
    btn.classList.toggle('active', key === roomFilter);
    btn.textContent = `${labels[key]} (${counts[key] ?? 0})`;
  }

  const filtered = rooms.filter(r => {
    if (roomFilter === 'active') return r.phase === 'playing' || r.phase === 'reveal';
    if (roomFilter === 'lobby') return r.phase === 'lobby';
    if (roomFilter === 'done') return r.phase === 'done';
    return true;
  });

  if (!filtered.length) {
    byId('liveRoomsList').innerHTML = `<div class="empty-box">目前此分類沒有房間紀錄</div>`;
    return;
  }

  byId('liveRoomsList').innerHTML = filtered.map(r => {
    const meta = games[r.game] || {icon: '🎁', title: r.game};
    const isLive = r.onlineCount > 0;
    const seatsHtml = r.seats.map(s => {
      const num = String(s.giftNumber).padStart(2, '0');
      const statusMark = r.phase === 'playing' ? (s.submitted ? ' ✓' : ' …') : '';
      return `<span class="seat-chip${s.online ? ' online' : ''}" title="${s.online ? '在線' : '離線'}${s.submitted ? '・已送出本輪答案' : ''}">${esc(s.avatar)} ${num}${statusMark}</span>`;
    }).join('');
    return `
      <article class="room-item${isLive ? ' is-live' : ''}">
        <div class="room-top">
          <div class="room-title">
            <span class="room-code">${esc(r.code)}</span>
            <strong>${esc(meta.icon)} ${esc(meta.title)}</strong>
            <span class="phase-pill ${esc(r.phase)}">${esc(phaseText(r))}</span>
          </div>
          <div class="room-metrics mono">
            <span class="online-badge${isLive ? ' active' : ''}">${isLive ? '🟢' : '⚪'} ${r.onlineCount}/${r.playerCount} 在線</span>
            ${r.phase === 'playing' ? `<span>📝 已交卷 ${r.submittedCount}/${r.playerCount}</span>` : ''}
            <span class="muted">上限 ${r.capacity} · ${r.roundsTotal}輪/${r.secondsPerRound}s · ${esc(fmtIdle(r.idleSec))}</span>
          </div>
        </div>
        <div class="seat-strip">${seatsHtml}</div>
      </article>
    `;
  }).join('');
}

function getTrendBuckets(stats) {
  if (trendMode === '24h') {
    return stats.series.hourly24h.map(b => {
      const d = new Date(b.hour);
      const hh = String(d.getHours()).padStart(2, '0');
      return {
        shortLabel: hh + '時',
        fullLabel: d.toLocaleString('zh-Hant', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false}),
        ...b
      };
    });
  }
  const slice = trendMode === '7d' ? stats.series.daily30d.slice(-7) : stats.series.daily30d;
  return slice.map(b => ({
    shortLabel: b.day.slice(5).replace('-', '/'),
    fullLabel: b.day,
    ...b
  }));
}

function renderTrend(stats) {
  for (const btn of byId('trendTabs').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.trend === trendMode);
  }
  const buckets = getTrendBuckets(stats);
  if (selectedBucketIndex < 0 || selectedBucketIndex >= buckets.length) {
    selectedBucketIndex = buckets.length - 1;
  }
  const totalBots = buckets.reduce((s, b) => s + (b.botHits || 0), 0);
  byId('botNote').textContent = `點擊時間柱可檢視明細（此區間已自動排除爬蟲與監控探針請求 ${fmtInt(totalBots)} 次）`;

  const maxPv = Math.max(1, ...buckets.map(b => Math.max(b.pv, b.uv)));
  const active = buckets[selectedBucketIndex] || buckets[buckets.length - 1];

  byId('trendInspector').innerHTML = active ? `
    <strong>📅 ${esc(active.fullLabel)}</strong>
    <span class="mono">UV <b>${fmtInt(active.uv)}</b> · PV <b>${fmtInt(active.pv)}</b> · 邀請進站 <b>${fmtInt(active.invitePv)}</b> · 開房 <b>${fmtInt(active.roomsCreated)}</b> · 開局 <b>${fmtInt(active.gamesStarted)}</b> · 完賽 <b>${fmtInt(active.gamesFinished)}</b></span>
  ` : '';

  byId('trendChart').innerHTML = buckets.map((b, i) => {
    const pvHeight = b.pv > 0 ? Math.max(6, Math.round((b.pv / maxPv) * 100)) : 2;
    const uvRatio = b.pv > 0 ? Math.min(100, Math.round((b.uv / b.pv) * 100)) : 0;
    const hasGame = b.roomsCreated > 0 || b.gamesFinished > 0;
    const showLabel = buckets.length <= 12 || i % (buckets.length > 24 ? 3 : 2) === 0 || i === buckets.length - 1;
    return `
      <div class="bar-col${i === selectedBucketIndex ? ' selected' : ''}" data-bucket-idx="${i}" title="${esc(b.fullLabel)}: UV ${b.uv} / PV ${b.pv} / 開房 ${b.roomsCreated}">
        <div class="bar-track">
          ${hasGame ? '<span class="bar-game-dot" title="此時段有開房或完賽"></span>' : ''}
          <div class="bar-pv" style="height:${pvHeight}%">
            <div class="bar-uv" style="height:${uvRatio}%"></div>
          </div>
        </div>
        <span class="bar-label">${showLabel ? esc(b.shortLabel) : '&nbsp;'}</span>
      </div>
    `;
  }).join('');
}

function renderFunnel(stats) {
  for (const btn of byId('funnelTabs').querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.funnel === funnelRange);
  }
  const f = stats.funnels[funnelRange] || stats.funnels.days30;
  const base = Math.max(1, f.uv, f.roomsCreated);
  const steps = [
    {label: '1. 進站不重複訪客 (UV)', count: f.uv, rate: `總瀏覽 ${fmtInt(f.pv)} PV`, width: (f.uv / base) * 100},
    {label: '2. 建立新房間', count: f.roomsCreated, rate: `訪客開房率 ${pct(f.roomsCreated, f.uv)}`, width: (f.roomsCreated / base) * 100},
    {label: '3. 滿 4 人正式開局', count: f.gamesStarted, rate: `開房成局率 ${pct(f.gamesStarted, f.roomsCreated + f.replays)}`, width: (f.gamesStarted / base) * 100},
    {label: '4. 順利完賽結算', count: f.gamesFinished, rate: `開局完賽率 ${pct(f.gamesFinished, f.gamesStarted)}`, width: (f.gamesFinished / base) * 100},
    {label: '5. 原班人馬續玩 (再來一局)', count: f.replays, rate: `完賽續玩率 ${pct(f.replays, f.gamesFinished)}`, width: (f.replays / base) * 100}
  ];

  byId('funnelBody').innerHTML = `
    <div class="funnel-list">
      ${steps.map(s => `
        <div class="funnel-step">
          <div class="funnel-row">
            <span>${esc(s.label)}</span>
            <span class="mono"><b>${fmtInt(s.count)}</b> <small class="muted">(${esc(s.rate)})</small></span>
          </div>
          <div class="funnel-bar-bg">
            <div class="funnel-bar-fill" style="width:${Math.max(s.count > 0 ? 4 : 0, Math.min(100, Math.round(s.width)))}%"></div>
          </div>
        </div>
      `).join('')}
    </div>
    <div class="funnel-highlight">
      <span>🎁 此區間實際開局參與總人次</span>
      <strong class="mono">${fmtInt(f.playersParticipated)} 人次</strong>
    </div>
  `;
}

function renderDimBlock(title, items) {
  if (!items || !items.length) {
    return `<div class="dim-group"><h3>${esc(title)}</h3><p class="muted">尚無統計資料</p></div>`;
  }
  const total = items.reduce((s, x) => s + x.hits, 0) || 1;
  return `
    <div class="dim-group">
      <h3>${esc(title)}</h3>
      <div class="dim-list">
        ${items.map(item => {
          const ratio = Math.round((item.hits / total) * 100);
          return `
            <div class="dim-row">
              <span class="dim-name" title="${esc(item.label)}">${esc(item.label)}</span>
              <div class="dim-track"><div class="dim-fill" style="width:${Math.max(3, ratio)}%"></div></div>
              <span class="mono">${fmtInt(item.hits)} <small class="muted">(${ratio}%)</small></span>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function renderDimensions(stats) {
  const d = stats.dimensions30d;
  byId('dimensionsBody').innerHTML =
    renderDimBlock('🚪 進站入口', d.entries) +
    renderDimBlock('📣 流量來源管道 Top 10', d.sources) +
    renderDimBlock('📱 玩家裝置分佈', d.devices);
}

function renderGames(stats) {
  byId('gamesMatrix').innerHTML = (stats.games || []).map(g => {
    const meta = games[g.game] || {icon: '🎁', title: g.game, label: ''};
    return `
      <article class="game-stat-card">
        <div class="game-stat-head">
          <div class="game-stat-title">
            <span>${esc(meta.icon)}</span>
            <span>${esc(meta.title)}</span>
          </div>
          <span class="phase-pill">${esc(meta.label || '')}</span>
        </div>
        <div class="stat-pairs mono">
          <div class="stat-pair"><span>總開局 / 建立場數</span><strong>${fmtInt(g.started)} / ${fmtInt(g.sessions)}</strong></div>
          <div class="stat-pair"><span>完賽場數（完賽率）</span><strong>${fmtInt(g.finished)} (${g.completionRate}%)</strong></div>
          <div class="stat-pair"><span>平均人數 / 單場最高</span><strong>${g.avgPlayers} 人 / ${g.maxPlayers} 人</strong></div>
          <div class="stat-pair"><span>全員提前交卷率</span><strong>${g.earlyRate}%</strong></div>
          <div class="stat-pair"><span>原班續玩選用次數</span><strong>${fmtInt(g.replays)} 次</strong></div>
          <div class="stat-pair"><span>心願鎖定 / 換機回席</span><strong>${fmtInt(g.wishes)} / ${fmtInt(g.recovers + g.passes)}</strong></div>
        </div>
      </article>
    `;
  }).join('');
}

function renderSystem(stats) {
  const s = stats.system;
  const err4xxHtml = s.clientErrors4xx.length
    ? `<ul class="err-list">${s.clientErrors4xx.map(e => `<li><span>${esc(e.label)}</span><strong class="mono">${fmtInt(e.count)}</strong></li>`).join('')}</ul>`
    : '<p class="muted">目前無 4xx 錯誤紀錄</p>';

  const err5xxHtml = s.recentServerErrors.length
    ? `<ul class="err-list">${s.recentServerErrors.map(e => `<li><span><b>${esc(e.method)} ${esc(e.path)}</b> · ${esc(e.message)}</span><span class="mono muted">${new Date(e.at).toLocaleTimeString('zh-Hant', {hour12: false})}</span></li>`).join('')}</ul>`
    : '<p class="muted">✅ 目前無任何 5xx 系統例外錯誤</p>';

  byId('systemBody').innerHTML = `
    <div class="sys-grid mono">
      <div class="sys-box"><span>服務連續運行 (Uptime)</span><strong>${esc(fmtDuration(stats.uptimeSec))}</strong></div>
      <div class="sys-box"><span>記憶體 (RSS / Heap)</span><strong>${esc(fmtBytes(s.rssBytes))} / ${esc(fmtBytes(s.heapUsedBytes))}</strong></div>
      <div class="sys-box"><span>SQLite 資料庫大小</span><strong>${esc(fmtBytes(s.dbSizeBytes))}</strong></div>
      <div class="sys-box"><span>近 60 分鐘請求 (輪詢/操作)</span><strong>${fmtInt(s.requests60m)} (${fmtInt(s.pollRequests60m)}/${fmtInt(s.actionRequests60m)})</strong></div>
      <div class="sys-box"><span>歷史累計記錄場次</span><strong>${fmtInt(s.totalSessionsRecorded)} 場 · Node ${esc(s.nodeVersion)}</strong></div>
    </div>
    <div class="diag-cols">
      <div class="diag-box">
        <h3>⚠️ 常見前端阻擋狀態 (4xx)</h3>
        ${err4xxHtml}
      </div>
      <div class="diag-box">
        <h3>🚨 最近伺服器例外錯誤 (5xx)</h3>
        ${err5xxHtml}
      </div>
    </div>
  `;
}

function renderAll(stats) {
  latestStats = stats;
  renderDeployBanner(stats.deployStatus, stats.serverTime);
  renderKpis(stats);
  renderLiveRooms(stats);
  renderTrend(stats);
  renderFunnel(stats);
  renderDimensions(stats);
  renderGames(stats);
  renderSystem(stats);
}

async function loadStats() {
  if (loading) return;
  loading = true;
  try {
    const stats = await api('/api/admin/stats');
    byId('dashError').hidden = true;
    showDash();
    renderAll(stats);
  } catch (e) {
    if (e.status === 401) {
      showLogin();
    } else {
      const banner = byId('dashError');
      banner.hidden = false;
      banner.textContent = '讀取統計失敗：' + e.message;
    }
  } finally {
    loading = false;
  }
}

byId('loginForm').onsubmit = async e => {
  e.preventDefault();
  const btn = byId('loginSubmit');
  const password = byId('passwordInput').value;
  btn.disabled = true;
  byId('loginError').hidden = true;
  try {
    await api('/api/admin/login', {password});
    byId('passwordInput').value = '';
    await loadStats();
  } catch (err) {
    showLogin(err.message);
  } finally {
    btn.disabled = false;
  }
};

byId('logoutBtn').onclick = async () => {
  await api('/api/admin/logout', {}).catch(() => {});
  latestStats = null;
  showLogin();
};

byId('refreshBtn').onclick = () => loadStats();

byId('roomFilters').onclick = e => {
  const btn = e.target.closest('[data-room-filter]');
  if (!btn || !latestStats) return;
  roomFilter = btn.dataset.roomFilter;
  renderLiveRooms(latestStats);
};

byId('trendTabs').onclick = e => {
  const btn = e.target.closest('[data-trend]');
  if (!btn || !latestStats) return;
  trendMode = btn.dataset.trend;
  selectedBucketIndex = -1;
  renderTrend(latestStats);
};

byId('trendChart').onclick = e => {
  const col = e.target.closest('[data-bucket-idx]');
  if (!col || !latestStats) return;
  selectedBucketIndex = Number(col.dataset.bucketIdx);
  renderTrend(latestStats);
};

byId('funnelTabs').onclick = e => {
  const btn = e.target.closest('[data-funnel]');
  if (!btn || !latestStats) return;
  funnelRange = btn.dataset.funnel;
  renderFunnel(latestStats);
};

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !byId('dashView').hidden && byId('autoRefresh').checked) {
    loadStats();
  }
});

setInterval(() => {
  if (!document.hidden && !byId('dashView').hidden && byId('autoRefresh').checked) {
    loadStats();
  }
}, 5000);

// Initial boot
(async () => {
  try {
    const session = await api('/api/admin/session');
    if (session.authenticated) await loadStats();
    else showLogin();
  } catch (e) {
    showLogin(e.message);
  }
})();
