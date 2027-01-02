(() => {
  const PAGE_SIZE = 25;

  const state = {
    range: '7d',
    page: 1,
    convPage: 1,
    locationMode: 'countries',
    clientMode: 'browsers',
    filters: {},
    onlineCount: 0,
    summary: null,
    visitsPage: null,
    conversionsPage: null,
    eventSource: null,
    refreshTimer: null,
  };

  const els = {
    loginView: document.getElementById('login-view'),
    loginForm: document.getElementById('login-form'),
    loginHint: document.getElementById('login-hint'),
    loginError: document.getElementById('login-error'),
    loginSubmit: document.getElementById('login-submit'),
    passwordInput: document.getElementById('password-input'),
    dashboardView: document.getElementById('dashboard-view'),
    headerOnlineCount: document.getElementById('header-online-count'),
    headerOnlineDot: document.getElementById('header-online-dot'),
    kpiOnline: document.getElementById('kpi-online'),
    kpiOnlineDot: document.getElementById('kpi-online-dot'),
    kpiOnlineSub: document.getElementById('kpi-online-sub'),
    kpiVisitsLabel: document.getElementById('kpi-visits-label'),
    kpiVisits: document.getElementById('kpi-visits'),
    kpiToday: document.getElementById('kpi-today'),
    kpiConversionsLabel: document.getElementById('kpi-conversions-label'),
    kpiConversions: document.getElementById('kpi-conversions'),
    kpiConversionsToday: document.getElementById('kpi-conversions-today'),
    kpiTopCountry: document.getElementById('kpi-top-country'),
    kpiTopCountrySub: document.getElementById('kpi-top-country-sub'),
    kpiLastVisit: document.getElementById('kpi-last-visit'),
    kpiLastVisitSub: document.getElementById('kpi-last-visit-sub'),
    streamStatus: document.getElementById('stream-status'),
    rangeSelector: document.getElementById('range-selector'),
    refreshBtn: document.getElementById('refresh-btn'),
    logoutBtn: document.getElementById('logout-btn'),
    activeFilters: document.getElementById('active-filters'),
    chartSubtitle: document.getElementById('chart-subtitle'),
    chartTooltip: document.getElementById('chart-tooltip'),
    chartContainer: document.getElementById('chart-container'),
    locationTab: document.getElementById('location-tab'),
    locationList: document.getElementById('location-list'),
    platformList: document.getElementById('platform-list'),
    clientTab: document.getElementById('client-tab'),
    clientList: document.getElementById('client-list'),
    tableMeta: document.getElementById('table-meta'),
    prevPage: document.getElementById('prev-page'),
    nextPage: document.getElementById('next-page'),
    pageIndicator: document.getElementById('page-indicator'),
    visitsTbody: document.getElementById('visits-tbody'),
    conversionsMeta: document.getElementById('conversions-meta'),
    convPrevPage: document.getElementById('conv-prev-page'),
    convNextPage: document.getElementById('conv-next-page'),
    convPageIndicator: document.getElementById('conv-page-indicator'),
    conversionsTbody: document.getElementById('conversions-tbody'),
  };

  const FILTER_LABELS = {
    country: 'Country',
    city: 'City',
    platform: 'Platform',
    browser: 'Browser',
    deviceModel: 'Device',
  };

  const formatNumber = (n) => new Intl.NumberFormat().format(n || 0);

  const formatRelativeTime = (iso) => {
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 10) return 'just now';
    if (diffSec < 60) return `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(iso).toLocaleDateString();
  };

  const formatLocalTimestamp = (iso) =>
    new Date(iso).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

  const formatBucketLabel = (bucket, unit) => {
    if (unit === 'hour') {
      return new Date(bucket).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    }
    const [y, m, d] = bucket.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  };

  const buildQueryParams = (extra = {}) => {
    const params = new URLSearchParams({ range: state.range });
    for (const [key, value] of Object.entries(state.filters)) {
      if (value) params.set(key, value);
    }
    for (const [key, value] of Object.entries(extra)) {
      params.set(key, String(value));
    }
    return params.toString();
  };

  const matchesActiveFilters = (record) => {
    for (const [key, value] of Object.entries(state.filters)) {
      if (value && record[key] !== value) return false;
    }
    return true;
  };

  const updateOnlineDisplay = (count) => {
    state.onlineCount = Math.max(0, Number(count) || 0);
    const formatted = formatNumber(state.onlineCount);
    els.headerOnlineCount.textContent = formatted;
    els.kpiOnline.textContent = formatted;
    const isActive = state.onlineCount > 0;
    els.headerOnlineDot.classList.toggle('active', isActive);
    els.kpiOnlineDot.classList.toggle('active', isActive);
    els.kpiOnlineSub.textContent =
      state.onlineCount === 1
        ? '1 active on site right now'
        : state.onlineCount > 1
          ? `${formatted} active on site right now`
          : 'No active visitors right now';
  };

  const renderFilterBar = () => {
    const entries = Object.entries(state.filters).filter(([, value]) => Boolean(value));
    els.activeFilters.replaceChildren();
    if (entries.length === 0) {
      els.activeFilters.classList.add('hidden');
      return;
    }
    els.activeFilters.classList.remove('hidden');

    for (const [key, value] of entries) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'filter-chip';
      chip.textContent = `${FILTER_LABELS[key] || key}: ${value} ×`;
      chip.addEventListener('click', () => {
        delete state.filters[key];
        state.page = 1;
        state.convPage = 1;
        void loadAllData();
      });
      els.activeFilters.appendChild(chip);
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'filter-clear';
    clearBtn.textContent = 'Clear filters';
    clearBtn.addEventListener('click', () => {
      state.filters = {};
      state.page = 1;
      state.convPage = 1;
      void loadAllData();
    });
    els.activeFilters.appendChild(clearBtn);
  };

  const renderKpis = (summary) => {
    const rangeLabel = state.range === 'all' ? 'all time' : state.range;
    els.kpiVisitsLabel.textContent = `Visits (${rangeLabel})`;
    els.kpiVisits.textContent = formatNumber(summary.totalVisits);
    els.kpiToday.textContent = `${formatNumber(summary.todayVisits)} today (UTC)`;

    els.kpiConversionsLabel.textContent = `Conversions (${rangeLabel})`;
    els.kpiConversions.textContent = formatNumber(summary.totalConversions);
    els.kpiConversionsToday.textContent = `${formatNumber(summary.todayConversions)} today (UTC)`;

    const topCountry = summary.breakdowns.countries[0];
    if (topCountry && summary.totalVisits > 0) {
      const pct = Math.round((topCountry.count / summary.totalVisits) * 100);
      els.kpiTopCountry.textContent = topCountry.label;
      els.kpiTopCountrySub.textContent = `${formatNumber(topCountry.count)} visits (${pct}%)`;
    } else {
      els.kpiTopCountry.textContent = '—';
      els.kpiTopCountrySub.textContent = 'No visits in range';
    }

    if (summary.lastVisit) {
      els.kpiLastVisit.textContent = formatRelativeTime(summary.lastVisit.timestamp);
      els.kpiLastVisitSub.textContent = `${summary.lastVisit.city}, ${summary.lastVisit.country}`;
    } else {
      els.kpiLastVisit.textContent = '—';
      els.kpiLastVisitSub.textContent = 'Waiting for first visit';
    }
  };

  const renderChart = (summary) => {
    els.chartContainer.replaceChildren();
    els.chartSubtitle.textContent =
      summary.bucketUnit === 'hour' ? 'Hourly human visits (last 24h)' : 'Daily human visits (UTC)';
    els.chartTooltip.textContent = 'Hover a bar for details';

    const points = summary.series;
    if (!points || points.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No visits recorded in this range yet.';
      els.chartContainer.appendChild(empty);
      return;
    }

    const svgNS = 'http://www.w3.org/2000/svg';
    const width = 960;
    const height = 190;
    const padLeft = 36;
    const padRight = 10;
    const padTop = 14;
    const padBottom = 26;
    const innerWidth = width - padLeft - padRight;
    const innerHeight = height - padTop - padBottom;
    const maxVal = Math.max(1, ...points.map((p) => p.count));

    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('class', 'chart-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Human visits over time');

    const ticks = [0, Math.ceil(maxVal / 2), maxVal];
    const uniqueTicks = [...new Set(ticks)];
    for (const tick of uniqueTicks) {
      const y = padTop + innerHeight - (tick / maxVal) * innerHeight;
      const line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', String(padLeft));
      line.setAttribute('x2', String(width - padRight));
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      line.setAttribute('class', 'chart-grid-line');
      svg.appendChild(line);

      const text = document.createElementNS(svgNS, 'text');
      text.setAttribute('x', String(padLeft - 8));
      text.setAttribute('y', String(y + 4));
      text.setAttribute('text-anchor', 'end');
      text.setAttribute('class', 'chart-axis-text');
      text.textContent = String(tick);
      svg.appendChild(text);
    }

    const step = innerWidth / points.length;
    const barWidth = Math.max(4, Math.min(34, step * 0.68));
    const labelEvery = Math.max(1, Math.ceil(points.length / 8));

    points.forEach((point, idx) => {
      const x = padLeft + idx * step + (step - barWidth) / 2;
      const barHeight = point.count > 0 ? Math.max(3, (point.count / maxVal) * innerHeight) : 2;
      const y = padTop + innerHeight - barHeight;
      const formattedLabel = formatBucketLabel(point.bucket, summary.bucketUnit);

      const rect = document.createElementNS(svgNS, 'rect');
      rect.setAttribute('x', String(x));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', String(barWidth));
      rect.setAttribute('height', String(barHeight));
      rect.setAttribute('rx', '3');
      rect.setAttribute('class', point.count > 0 ? 'chart-bar' : 'chart-bar-zero');
      rect.addEventListener('mouseenter', () => {
        const suffix = point.count === 1 ? 'visit' : 'visits';
        els.chartTooltip.textContent = `${formattedLabel} · ${formatNumber(point.count)} ${suffix}`;
      });
      svg.appendChild(rect);

      if (idx % labelEvery === 0 || idx === points.length - 1) {
        const label = document.createElementNS(svgNS, 'text');
        label.setAttribute('x', String(x + barWidth / 2));
        label.setAttribute('y', String(height - 6));
        label.setAttribute('text-anchor', 'middle');
        label.setAttribute('class', 'chart-axis-text');
        label.textContent = formattedLabel;
        svg.appendChild(label);
      }
    });

    els.chartContainer.appendChild(svg);
  };

  const renderBreakdownList = (container, items, filterKey, total) => {
    container.replaceChildren();
    if (!items || items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = 'No data in range.';
      container.appendChild(empty);
      return;
    }

    const maxCount = Math.max(1, items[0].count);
    for (const item of items) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'breakdown-row';
      if (state.filters[filterKey] === item.label) {
        row.classList.add('selected');
      }

      const bar = document.createElement('span');
      bar.className = 'breakdown-bar';
      bar.style.width = `${Math.max(4, Math.round((item.count / maxCount) * 100))}%`;
      row.appendChild(bar);

      const nameWrap = document.createElement('span');
      nameWrap.className = 'breakdown-name';
      nameWrap.textContent = item.label;
      if (item.country) {
        const meta = document.createElement('span');
        meta.className = 'breakdown-meta';
        meta.textContent = item.country;
        nameWrap.appendChild(meta);
      }
      row.appendChild(nameWrap);

      const countSpan = document.createElement('span');
      countSpan.className = 'breakdown-count mono';
      const pct = total > 0 ? Math.round((item.count / total) * 100) : 0;
      countSpan.textContent = `${formatNumber(item.count)} (${pct}%)`;
      row.appendChild(countSpan);

      row.addEventListener('click', () => {
        if (state.filters[filterKey] === item.label) {
          delete state.filters[filterKey];
        } else {
          state.filters[filterKey] = item.label;
        }
        state.page = 1;
        state.convPage = 1;
        void loadAllData();
      });

      container.appendChild(row);
    }
  };

  const renderBreakdowns = (summary) => {
    const locationItems =
      state.locationMode === 'cities' ? summary.breakdowns.cities : summary.breakdowns.countries;
    const locationKey = state.locationMode === 'cities' ? 'city' : 'country';
    renderBreakdownList(els.locationList, locationItems, locationKey, summary.totalVisits);

    renderBreakdownList(els.platformList, summary.breakdowns.platforms, 'platform', summary.totalVisits);

    const clientItems =
      state.clientMode === 'deviceModels' ? summary.breakdowns.deviceModels : summary.breakdowns.browsers;
    const clientKey = state.clientMode === 'deviceModels' ? 'deviceModel' : 'browser';
    renderBreakdownList(els.clientList, clientItems, clientKey, summary.totalVisits);
  };

  const createTimeCell = (timestamp) => {
    const timeTd = document.createElement('td');
    const primary = document.createElement('span');
    primary.className = 'time-primary mono';
    primary.textContent = formatLocalTimestamp(timestamp);
    const relative = document.createElement('span');
    relative.className = 'time-relative';
    relative.dataset.timestamp = timestamp;
    relative.textContent = formatRelativeTime(timestamp);
    timeTd.append(primary, relative);
    return timeTd;
  };

  const createVisitRow = (visit, highlight = false) => {
    const tr = document.createElement('tr');
    if (highlight) tr.className = 'live-flash';

    const locationTd = document.createElement('td');
    locationTd.textContent = `${visit.city}, ${visit.country}`;

    const platformTd = document.createElement('td');
    platformTd.textContent = visit.platform;

    const browserTd = document.createElement('td');
    browserTd.textContent = visit.browser;

    const deviceTd = document.createElement('td');
    deviceTd.textContent = visit.deviceModel;

    tr.append(createTimeCell(visit.timestamp), locationTd, platformTd, browserTd, deviceTd);
    return tr;
  };

  const createConversionRow = (conversion, highlight = false) => {
    const tr = document.createElement('tr');
    if (highlight) tr.className = 'live-flash';

    const cmdTd = document.createElement('td');
    const code = document.createElement('code');
    code.className = 'cmd-code';
    code.textContent = conversion.ffmpegCommand;
    cmdTd.appendChild(code);

    const locationTd = document.createElement('td');
    locationTd.textContent = `${conversion.city}, ${conversion.country}`;

    const platformTd = document.createElement('td');
    platformTd.textContent = conversion.platform;

    const browserTd = document.createElement('td');
    browserTd.textContent = conversion.browser;

    const deviceTd = document.createElement('td');
    deviceTd.textContent = conversion.deviceModel;

    tr.append(createTimeCell(conversion.timestamp), cmdTd, locationTd, platformTd, browserTd, deviceTd);
    return tr;
  };

  const renderVisitsTable = (data) => {
    els.visitsTbody.replaceChildren();
    const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
    const start = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
    const end = Math.min(data.total, data.page * data.pageSize);
    els.tableMeta.textContent =
      data.total === 0
        ? 'No visits match the current range and filters'
        : `Showing ${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(data.total)} visits`;
    els.pageIndicator.textContent = `Page ${data.page} / ${totalPages}`;
    els.prevPage.disabled = data.page <= 1;
    els.nextPage.disabled = data.page >= totalPages;

    if (data.visits.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'empty-state';
      td.textContent = 'No visits recorded yet.';
      tr.appendChild(td);
      els.visitsTbody.appendChild(tr);
      return;
    }

    for (const visit of data.visits) {
      els.visitsTbody.appendChild(createVisitRow(visit));
    }
  };

  const renderConversionsTable = (data) => {
    els.conversionsTbody.replaceChildren();
    const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
    const start = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
    const end = Math.min(data.total, data.page * data.pageSize);
    els.conversionsMeta.textContent =
      data.total === 0
        ? 'No completed conversions match the current range and filters'
        : `Showing ${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(data.total)} conversions`;
    els.convPageIndicator.textContent = `Page ${data.page} / ${totalPages}`;
    els.convPrevPage.disabled = data.page <= 1;
    els.convNextPage.disabled = data.page >= totalPages;

    if (data.conversions.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'empty-state';
      td.textContent = 'No completed conversions recorded yet.';
      tr.appendChild(td);
      els.conversionsTbody.appendChild(tr);
      return;
    }

    for (const conversion of data.conversions) {
      els.conversionsTbody.appendChild(createConversionRow(conversion));
    }
  };

  const showLogin = (configured = true) => {
    disconnectStream();
    els.dashboardView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    if (!configured) {
      els.loginHint.textContent =
        'No dashboard password is set yet. Run "python3 set_password.py --visits" on the server.';
      els.loginSubmit.disabled = true;
    } else {
      els.loginHint.textContent = 'Enter the visits dashboard password to view human traffic.';
      els.loginSubmit.disabled = false;
      els.passwordInput.focus();
    }
  };

  const showDashboard = () => {
    els.loginView.classList.add('hidden');
    els.dashboardView.classList.remove('hidden');
    void loadAllData();
    connectStream();
  };

  const fetchJson = async (url) => {
    const res = await fetch(url, { cache: 'no-store' });
    if (res.status === 401) {
      showLogin(true);
      return null;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  const loadAllData = async () => {
    renderFilterBar();
    try {
      const [summary, visitsPage, conversionsPage] = await Promise.all([
        fetchJson(`/visits/api/summary?${buildQueryParams()}`),
        fetchJson(`/visits/api/visits?${buildQueryParams({ page: state.page, pageSize: PAGE_SIZE })}`),
        fetchJson(`/visits/api/conversions?${buildQueryParams({ page: state.convPage, pageSize: PAGE_SIZE })}`),
      ]);
      if (!summary || !visitsPage || !conversionsPage) return;
      state.summary = summary;
      state.visitsPage = visitsPage;
      state.conversionsPage = conversionsPage;
      updateOnlineDisplay(summary.onlineCount);
      renderKpis(summary);
      renderChart(summary);
      renderBreakdowns(summary);
      renderVisitsTable(visitsPage);
      renderConversionsTable(conversionsPage);
    } catch (err) {
      console.error('Failed to load dashboard data:', err);
    }
  };

  const scheduleSummaryRefresh = () => {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      void loadAllData();
    }, 350);
  };

  const disconnectStream = () => {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
  };

  const connectStream = () => {
    disconnectStream();
    els.streamStatus.textContent = 'Connecting…';
    els.streamStatus.classList.remove('live');

    const source = new EventSource('/visits/api/stream');
    state.eventSource = source;

    const markLive = () => {
      els.streamStatus.textContent = 'Live';
      els.streamStatus.classList.add('live');
    };

    source.onopen = markLive;

    source.onmessage = (event) => {
      markLive();
      try {
        const payload = JSON.parse(event.data);
        if (typeof payload.onlineCount === 'number') {
          updateOnlineDisplay(payload.onlineCount);
        }
        if (payload.type === 'visit' && payload.visit) {
          if (state.page === 1 && matchesActiveFilters(payload.visit)) {
            const emptyRow = els.visitsTbody.querySelector('.empty-state');
            if (emptyRow) els.visitsTbody.replaceChildren();
            els.visitsTbody.prepend(createVisitRow(payload.visit, true));
            while (els.visitsTbody.children.length > PAGE_SIZE) {
              els.visitsTbody.lastElementChild.remove();
            }
          }
          scheduleSummaryRefresh();
        } else if (payload.type === 'conversion' && payload.conversion) {
          if (state.convPage === 1 && matchesActiveFilters(payload.conversion)) {
            const emptyRow = els.conversionsTbody.querySelector('.empty-state');
            if (emptyRow) els.conversionsTbody.replaceChildren();
            els.conversionsTbody.prepend(createConversionRow(payload.conversion, true));
            while (els.conversionsTbody.children.length > PAGE_SIZE) {
              els.conversionsTbody.lastElementChild.remove();
            }
          }
          scheduleSummaryRefresh();
        }
      } catch (err) {
        console.error('Invalid stream event:', err);
      }
    };

    source.onerror = () => {
      els.streamStatus.textContent = 'Reconnecting…';
      els.streamStatus.classList.remove('live');
    };
  };

  // Keep relative timestamps fresh without reloading data.
  setInterval(() => {
    if (els.dashboardView.classList.contains('hidden')) return;
    if (state.summary?.lastVisit) {
      els.kpiLastVisit.textContent = formatRelativeTime(state.summary.lastVisit.timestamp);
    }
    for (const node of document.querySelectorAll('[data-timestamp]')) {
      node.textContent = formatRelativeTime(node.dataset.timestamp);
    }
  }, 15_000);

  // Event listeners
  els.loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    els.loginError.classList.add('hidden');
    els.loginSubmit.disabled = true;
    try {
      const res = await fetch('/visits/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: els.passwordInput.value }),
      });
      if (res.ok) {
        els.passwordInput.value = '';
        showDashboard();
      } else {
        const data = await res.json().catch(() => ({}));
        els.loginError.textContent = data.error || 'Login failed.';
        els.loginError.classList.remove('hidden');
        els.passwordInput.select();
      }
    } catch {
      els.loginError.textContent = 'Could not reach the server.';
      els.loginError.classList.remove('hidden');
    } finally {
      els.loginSubmit.disabled = false;
    }
  });

  els.logoutBtn.addEventListener('click', async () => {
    await fetch('/visits/api/logout', { method: 'POST' }).catch(() => {});
    showLogin(true);
  });

  els.refreshBtn.addEventListener('click', () => {
    void loadAllData();
  });

  els.rangeSelector.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-range]');
    if (!btn) return;
    state.range = btn.dataset.range;
    state.page = 1;
    state.convPage = 1;
    for (const b of els.rangeSelector.querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    void loadAllData();
  });

  els.locationTab.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn) return;
    state.locationMode = btn.dataset.mode;
    for (const b of els.locationTab.querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    if (state.summary) renderBreakdowns(state.summary);
  });

  els.clientTab.addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn) return;
    state.clientMode = btn.dataset.mode;
    for (const b of els.clientTab.querySelectorAll('button')) {
      b.classList.toggle('active', b === btn);
    }
    if (state.summary) renderBreakdowns(state.summary);
  });

  els.prevPage.addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      void loadAllData();
    }
  });

  els.nextPage.addEventListener('click', () => {
    if (!state.visitsPage) return;
    const totalPages = Math.max(1, Math.ceil(state.visitsPage.total / state.visitsPage.pageSize));
    if (state.page < totalPages) {
      state.page += 1;
      void loadAllData();
    }
  });

  els.convPrevPage.addEventListener('click', () => {
    if (state.convPage > 1) {
      state.convPage -= 1;
      void loadAllData();
    }
  });

  els.convNextPage.addEventListener('click', () => {
    if (!state.conversionsPage) return;
    const totalPages = Math.max(1, Math.ceil(state.conversionsPage.total / state.conversionsPage.pageSize));
    if (state.convPage < totalPages) {
      state.convPage += 1;
      void loadAllData();
    }
  });

  // Bootstrap auth check
  (async () => {
    try {
      const res = await fetch('/visits/api/auth', { cache: 'no-store' });
      const data = await res.json();
      if (data.authenticated) {
        showDashboard();
      } else {
        showLogin(Boolean(data.configured));
      }
    } catch {
      showLogin(true);
    }
  })();
})();
