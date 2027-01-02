/**
 * Client-side script for the password-protected /visits dashboard.
 *
 * Security note: all database values (city, country, browser, FFmpeg command, etc.) are inserted
 * via `textContent` and DOM nodes — never `innerHTML` — so stored strings can never execute HTML/JS.
 */
(() => {
  const PAGE_SIZE = 25;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const FILTER_LABELS = {
    country: 'Country',
    city: 'City',
    platform: 'Platform',
    browser: 'Browser',
    deviceModel: 'Device',
  };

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

  const byId = (id) => document.getElementById(id);
  const els = {
    loginView: byId('login-view'),
    loginForm: byId('login-form'),
    loginHint: byId('login-hint'),
    loginError: byId('login-error'),
    loginSubmit: byId('login-submit'),
    passwordInput: byId('password-input'),
    dashboardView: byId('dashboard-view'),
    headerOnlineCount: byId('header-online-count'),
    headerOnlineDot: byId('header-online-dot'),
    kpiOnline: byId('kpi-online'),
    kpiOnlineDot: byId('kpi-online-dot'),
    kpiOnlineSub: byId('kpi-online-sub'),
    kpiVisitsLabel: byId('kpi-visits-label'),
    kpiVisits: byId('kpi-visits'),
    kpiToday: byId('kpi-today'),
    kpiConversionsLabel: byId('kpi-conversions-label'),
    kpiConversions: byId('kpi-conversions'),
    kpiConversionsToday: byId('kpi-conversions-today'),
    kpiTopCountry: byId('kpi-top-country'),
    kpiTopCountrySub: byId('kpi-top-country-sub'),
    kpiLastVisit: byId('kpi-last-visit'),
    kpiLastVisitSub: byId('kpi-last-visit-sub'),
    streamStatus: byId('stream-status'),
    rangeSelector: byId('range-selector'),
    refreshBtn: byId('refresh-btn'),
    logoutBtn: byId('logout-btn'),
    activeFilters: byId('active-filters'),
    chartSubtitle: byId('chart-subtitle'),
    chartTooltip: byId('chart-tooltip'),
    chartContainer: byId('chart-container'),
    locationTab: byId('location-tab'),
    locationList: byId('location-list'),
    platformList: byId('platform-list'),
    clientTab: byId('client-tab'),
    clientList: byId('client-list'),
    tableMeta: byId('table-meta'),
    prevPage: byId('prev-page'),
    nextPage: byId('next-page'),
    pageIndicator: byId('page-indicator'),
    visitsTbody: byId('visits-tbody'),
    conversionsMeta: byId('conversions-meta'),
    convPrevPage: byId('conv-prev-page'),
    convNextPage: byId('conv-next-page'),
    convPageIndicator: byId('conv-page-indicator'),
    conversionsTbody: byId('conversions-tbody'),
  };

  // ---------------------------------------------------------------------------
  // Formatting & query helpers
  // ---------------------------------------------------------------------------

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

  const matchesActiveFilters = (record) =>
    Object.entries(state.filters).every(([key, value]) => !value || record[key] === value);

  const resetPagesAndReload = () => {
    state.page = 1;
    state.convPage = 1;
    void loadAllData();
  };

  // ---------------------------------------------------------------------------
  // Rendering: KPIs, filters, SVG bar chart, breakdowns & tables
  // ---------------------------------------------------------------------------

  const updateOnlineDisplay = (count) => {
    state.onlineCount = Math.max(0, Number(count) || 0);
    const formatted = formatNumber(state.onlineCount);
    const isActive = state.onlineCount > 0;
    els.headerOnlineCount.textContent = formatted;
    els.kpiOnline.textContent = formatted;
    els.headerOnlineDot.classList.toggle('active', isActive);
    els.kpiOnlineDot.classList.toggle('active', isActive);
    els.kpiOnlineSub.textContent =
      state.onlineCount === 1
        ? '1 active on site right now'
        : isActive
          ? `${formatted} active on site right now`
          : 'No active visitors right now';
  };

  const renderFilterBar = () => {
    const entries = Object.entries(state.filters).filter(([, value]) => Boolean(value));
    els.activeFilters.replaceChildren();
    els.activeFilters.classList.toggle('hidden', entries.length === 0);
    if (entries.length === 0) return;

    for (const [key, value] of entries) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'filter-chip';
      chip.textContent = `${FILTER_LABELS[key] || key}: ${value} ×`;
      chip.addEventListener('click', () => {
        delete state.filters[key];
        resetPagesAndReload();
      });
      els.activeFilters.appendChild(chip);
    }

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'filter-clear';
    clearBtn.textContent = 'Clear filters';
    clearBtn.addEventListener('click', () => {
      state.filters = {};
      resetPagesAndReload();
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

  const svgEl = (tag, attrs) => {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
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

    const width = 960;
    const height = 190;
    const pad = { left: 36, right: 10, top: 14, bottom: 26 };
    const innerW = width - pad.left - pad.right;
    const innerH = height - pad.top - pad.bottom;
    const maxVal = Math.max(1, ...points.map((p) => p.count));

    const svg = svgEl('svg', {
      viewBox: `0 0 ${width} ${height}`,
      class: 'chart-svg',
      role: 'img',
      'aria-label': 'Human visits over time',
    });

    // Horizontal guide lines at 0, midpoint, and max.
    for (const tick of [...new Set([0, Math.ceil(maxVal / 2), maxVal])]) {
      const y = pad.top + innerH - (tick / maxVal) * innerH;
      svg.appendChild(svgEl('line', { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: 'chart-grid-line' }));
      const text = svgEl('text', { x: pad.left - 8, y: y + 4, 'text-anchor': 'end', class: 'chart-axis-text' });
      text.textContent = String(tick);
      svg.appendChild(text);
    }

    const step = innerW / points.length;
    const barW = Math.max(4, Math.min(34, step * 0.68));
    const labelEvery = Math.max(1, Math.ceil(points.length / 8));

    points.forEach((point, idx) => {
      const x = pad.left + idx * step + (step - barW) / 2;
      const barH = point.count > 0 ? Math.max(3, (point.count / maxVal) * innerH) : 2;
      const y = pad.top + innerH - barH;
      const labelText = formatBucketLabel(point.bucket, summary.bucketUnit);

      const rect = svgEl('rect', {
        x,
        y,
        width: barW,
        height: barH,
        rx: 3,
        class: point.count > 0 ? 'chart-bar' : 'chart-bar-zero',
      });
      rect.addEventListener('mouseenter', () => {
        const unit = point.count === 1 ? 'visit' : 'visits';
        els.chartTooltip.textContent = `${labelText} · ${formatNumber(point.count)} ${unit}`;
      });
      svg.appendChild(rect);

      if (idx % labelEvery === 0 || idx === points.length - 1) {
        const label = svgEl('text', {
          x: x + barW / 2,
          y: height - 6,
          'text-anchor': 'middle',
          class: 'chart-axis-text',
        });
        label.textContent = labelText;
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
      row.classList.toggle('selected', state.filters[filterKey] === item.label);

      const bar = document.createElement('span');
      bar.className = 'breakdown-bar';
      bar.style.width = `${Math.max(4, Math.round((item.count / maxCount) * 100))}%`;

      const nameWrap = document.createElement('span');
      nameWrap.className = 'breakdown-name';
      nameWrap.textContent = item.label;
      if (item.country) {
        const meta = document.createElement('span');
        meta.className = 'breakdown-meta';
        meta.textContent = item.country;
        nameWrap.appendChild(meta);
      }

      const countSpan = document.createElement('span');
      countSpan.className = 'breakdown-count mono';
      const pct = total > 0 ? Math.round((item.count / total) * 100) : 0;
      countSpan.textContent = `${formatNumber(item.count)} (${pct}%)`;

      row.append(bar, nameWrap, countSpan);
      row.addEventListener('click', () => {
        if (state.filters[filterKey] === item.label) delete state.filters[filterKey];
        else state.filters[filterKey] = item.label;
        resetPagesAndReload();
      });
      container.appendChild(row);
    }
  };

  const renderBreakdowns = (summary) => {
    const isCities = state.locationMode === 'cities';
    renderBreakdownList(
      els.locationList,
      isCities ? summary.breakdowns.cities : summary.breakdowns.countries,
      isCities ? 'city' : 'country',
      summary.totalVisits,
    );
    renderBreakdownList(els.platformList, summary.breakdowns.platforms, 'platform', summary.totalVisits);

    const isDevices = state.clientMode === 'deviceModels';
    renderBreakdownList(
      els.clientList,
      isDevices ? summary.breakdowns.deviceModels : summary.breakdowns.browsers,
      isDevices ? 'deviceModel' : 'browser',
      summary.totalVisits,
    );
  };

  const createTimeCell = (timestamp) => {
    const td = document.createElement('td');
    const primary = document.createElement('span');
    primary.className = 'time-primary mono';
    primary.textContent = formatLocalTimestamp(timestamp);
    const relative = document.createElement('span');
    relative.className = 'time-relative';
    relative.dataset.timestamp = timestamp;
    relative.textContent = formatRelativeTime(timestamp);
    td.append(primary, relative);
    return td;
  };

  const textCell = (text) => {
    const td = document.createElement('td');
    td.textContent = text;
    return td;
  };

  const createVisitRow = (visit, highlight = false) => {
    const tr = document.createElement('tr');
    if (highlight) tr.className = 'live-flash';
    tr.append(
      createTimeCell(visit.timestamp),
      textCell(`${visit.city}, ${visit.country}`),
      textCell(visit.platform),
      textCell(visit.browser),
      textCell(visit.deviceModel),
    );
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

    tr.append(
      createTimeCell(conversion.timestamp),
      cmdTd,
      textCell(`${conversion.city}, ${conversion.country}`),
      textCell(conversion.platform),
      textCell(conversion.browser),
      textCell(conversion.deviceModel),
    );
    return tr;
  };

  /** Shared paginated table renderer for both Recent visits and Completed file conversions. */
  const renderTable = ({ tbody, metaEl, pageEl, prevBtn, nextBtn, rows, data, colSpan, noun, emptyText, buildRow }) => {
    tbody.replaceChildren();
    const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
    const start = data.total === 0 ? 0 : (data.page - 1) * data.pageSize + 1;
    const end = Math.min(data.total, data.page * data.pageSize);
    metaEl.textContent =
      data.total === 0
        ? `No ${noun} match the current range and filters`
        : `Showing ${formatNumber(start)}–${formatNumber(end)} of ${formatNumber(data.total)} ${noun}`;
    pageEl.textContent = `Page ${data.page} / ${totalPages}`;
    prevBtn.disabled = data.page <= 1;
    nextBtn.disabled = data.page >= totalPages;

    if (rows.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = colSpan;
      td.className = 'empty-state';
      td.textContent = emptyText;
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (const row of rows) tbody.appendChild(buildRow(row));
  };

  /** Prepend a newly arrived SSE record at the top of page 1 if it matches active filters. */
  const prependLiveRow = (tbody, currentPage, record, buildRow) => {
    if (currentPage !== 1 || !matchesActiveFilters(record)) return;
    if (tbody.querySelector('.empty-state')) tbody.replaceChildren();
    tbody.prepend(buildRow(record, true));
    while (tbody.children.length > PAGE_SIZE) tbody.lastElementChild.remove();
  };

  // ---------------------------------------------------------------------------
  // Authentication, data loading & live SSE stream
  // ---------------------------------------------------------------------------

  const showLogin = (configured = true) => {
    disconnectStream();
    els.dashboardView.classList.add('hidden');
    els.loginView.classList.remove('hidden');
    els.loginSubmit.disabled = !configured;
    els.loginHint.textContent = configured
      ? 'Enter the visits dashboard password to view human traffic.'
      : 'No dashboard password is set yet. Run "python3 set_password.py --visits" on the server.';
    if (configured) els.passwordInput.focus();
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
      renderTable({
        tbody: els.visitsTbody,
        metaEl: els.tableMeta,
        pageEl: els.pageIndicator,
        prevBtn: els.prevPage,
        nextBtn: els.nextPage,
        rows: visitsPage.visits,
        data: visitsPage,
        colSpan: 5,
        noun: 'visits',
        emptyText: 'No visits recorded yet.',
        buildRow: createVisitRow,
      });
      renderTable({
        tbody: els.conversionsTbody,
        metaEl: els.conversionsMeta,
        pageEl: els.convPageIndicator,
        prevBtn: els.convPrevPage,
        nextBtn: els.convNextPage,
        rows: conversionsPage.conversions,
        data: conversionsPage,
        colSpan: 6,
        noun: 'conversions',
        emptyText: 'No completed conversions recorded yet.',
        buildRow: createConversionRow,
      });
    } catch (err) {
      console.error('Failed to load dashboard data:', err);
    }
  };

  // Debounce full KPI/chart refreshes if several live events arrive back-to-back.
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

    // EventSource automatically attaches the HttpOnly visits_session cookie on same-origin requests.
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
        if (typeof payload.onlineCount === 'number') updateOnlineDisplay(payload.onlineCount);

        if (payload.type === 'visit' && payload.visit) {
          prependLiveRow(els.visitsTbody, state.page, payload.visit, createVisitRow);
          scheduleSummaryRefresh();
        } else if (payload.type === 'conversion' && payload.conversion) {
          prependLiveRow(els.conversionsTbody, state.convPage, payload.conversion, createConversionRow);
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

  // ---------------------------------------------------------------------------
  // Event wiring & startup
  // ---------------------------------------------------------------------------

  const bindSegmented = (container, attr, onSelect) => {
    container.addEventListener('click', (event) => {
      const btn = event.target.closest(`button[data-${attr}]`);
      if (!btn) return;
      for (const b of container.querySelectorAll('button')) b.classList.toggle('active', b === btn);
      onSelect(btn.dataset[attr]);
    });
  };

  const bindPagination = (prevBtn, nextBtn, pageKey, dataKey) => {
    prevBtn.addEventListener('click', () => {
      if (state[pageKey] > 1) {
        state[pageKey] -= 1;
        void loadAllData();
      }
    });
    nextBtn.addEventListener('click', () => {
      const data = state[dataKey];
      if (!data) return;
      const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));
      if (state[pageKey] < totalPages) {
        state[pageKey] += 1;
        void loadAllData();
      }
    });
  };

  // Keep relative timestamps ("2m ago") fresh without re-fetching data.
  setInterval(() => {
    if (els.dashboardView.classList.contains('hidden')) return;
    if (state.summary?.lastVisit) {
      els.kpiLastVisit.textContent = formatRelativeTime(state.summary.lastVisit.timestamp);
    }
    for (const node of document.querySelectorAll('[data-timestamp]')) {
      node.textContent = formatRelativeTime(node.dataset.timestamp);
    }
  }, 15_000);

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

  els.refreshBtn.addEventListener('click', () => void loadAllData());

  bindSegmented(els.rangeSelector, 'range', (range) => {
    state.range = range;
    resetPagesAndReload();
  });
  bindSegmented(els.locationTab, 'mode', (mode) => {
    state.locationMode = mode;
    if (state.summary) renderBreakdowns(state.summary);
  });
  bindSegmented(els.clientTab, 'mode', (mode) => {
    state.clientMode = mode;
    if (state.summary) renderBreakdowns(state.summary);
  });

  bindPagination(els.prevPage, els.nextPage, 'page', 'visitsPage');
  bindPagination(els.convPrevPage, els.convNextPage, 'convPage', 'conversionsPage');

  // Check whether the browser already holds a valid session cookie on initial load.
  (async () => {
    try {
      const res = await fetch('/visits/api/auth', { cache: 'no-store' });
      const data = await res.json();
      if (data.authenticated) showDashboard();
      else showLogin(Boolean(data.configured));
    } catch {
      showLogin(true);
    }
  })();
})();
