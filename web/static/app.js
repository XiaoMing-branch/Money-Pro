(function () {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const MONTHS = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
  const PAYMENTS = ['微信', '支付宝', '银行卡', '信用卡', '其他'];
  const CAT_COLORS = {
    '车': '#4f7ec9',
    '宠物': '#c9705c',
    '日常生活': '#1d5f4e',
    '收入': '#bd8a33'
  };
  const EXTRA_COLORS = ['#7c9a8b', '#d0a85c', '#8a7bb0', '#5f9ea0', '#c98b6b', '#8f9e6f'];
  const PLAYBACK_KEY = 'money-pro-playback-v1';

  const state = {
    meta: null,
    view: 'dashboard',
    year: '',
    month: null,
    person: '',
    excludeTransfer: true,
    dashboard: null,
    records: new Map(),
    charts: {},
    chartsReady: false,
    tx: { page: 1, size: 20, category: '', direction: '', q: '', sort: 'date_desc', day: '', amount: '', includeTransfer: false },
    scan: null,
    scanLoaded: false,
    dashboardSeq: 0,
    txSeq: 0,
    modalSeq: 0,
    pendingImport: null,
    playback: { frames: [], data: null, index: 0, timer: null, playing: false, speed: 1, seq: 0, dedupe: true, month: null, lastSingleMonth: null, category: '', chartCategory: null }
  };

  /* ------------------------------------------------------------------ */
  /* 工具                                                               */
  /* ------------------------------------------------------------------ */

  const nf = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const nf0 = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });

  function money(value) {
    const num = Number(value) || 0;
    return (num < 0 ? '-' : '') + '¥' + nf.format(Math.abs(num));
  }

  function moneyShort(value) {
    const num = Number(value) || 0;
    const sign = num < 0 ? '-' : '';
    if (Math.abs(num) >= 10000) return sign + '¥' + (Math.abs(num) / 10000).toFixed(1) + '万';
    return sign + '¥' + nf0.format(Math.abs(num));
  }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function todayLocal() {
    const now = new Date();
    return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  }

  function debounce(fn, wait) {
    let timer = null;
    return function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function categoryColor(name, index) {
    if (CAT_COLORS[name]) return CAT_COLORS[name];
    return EXTRA_COLORS[index % EXTRA_COLORS.length];
  }

  async function api(path, options = {}) {
    const opts = { method: options.method || 'GET', headers: {} };
    if (options.body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, opts);
    let data = {};
    try { data = await res.json(); } catch (err) { data = {}; }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || ('请求失败（' + res.status + '）'));
    }
    return data;
  }

  function toast(message, type) {
    const stack = $('#toast-stack');
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' error' : '');
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(6px)';
      setTimeout(() => el.remove(), 220);
    }, 3200);
  }

  function recordKey(rec) { return String(rec && rec._row); }

  function recordExpected(rec) {
    return {
      date: rec.日期,
      amount: Number(rec.金额).toFixed(2),
      direction: rec.收支类型,
      person: rec.记录人,
      note: rec.备注
    };
  }

  function putRecords(items) {
    (items || []).forEach((rec) => state.records.set(recordKey(rec), rec));
  }

  /* ------------------------------------------------------------------ */
  /* 初始化                                                             */
  /* ------------------------------------------------------------------ */

  async function loadMeta() {
    const meta = await api('/api/meta');
    state.meta = meta;
    if (!state.year || !meta.years.includes(Number(state.year))) {
      state.year = String(meta.years[0] || new Date().getFullYear());
    }
    if (state.month === null || state.month === undefined) {
      const latestMonth = meta.latest ? Number(meta.latest.slice(5, 7)) : 0;
      state.month = latestMonth || 0;
    }
    if (state.person && !meta.persons.includes(state.person)) state.person = '';
    buildFilters();
    updateSource();
  }

  function buildFilters() {
    const meta = state.meta;
    if (!meta) return;

    const yearSelect = $('#year-select');
    yearSelect.innerHTML = meta.years.map((y) => `<option value="${y}">${y} 年</option>`).join('')
      || `<option value="${new Date().getFullYear()}">${new Date().getFullYear()} 年</option>`;
    yearSelect.value = state.year;

    const monthSelect = $('#month-select');
    monthSelect.innerHTML = '<option value="0">全年</option>' +
      MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('');
    monthSelect.value = String(state.month || 0);

    const personSelect = $('#person-select');
    personSelect.innerHTML = '<option value="">全部成员</option>' +
      meta.persons.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
    personSelect.value = state.person;

    $('#transfer-toggle').checked = state.excludeTransfer;

    const catSelect = $('#tx-category');
    const currentCat = state.tx.category;
    catSelect.innerHTML = '<option value="">全部分类</option>' +
      meta.categories.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
    catSelect.value = currentCat;

    $('#tx-size').value = String(state.tx.size);
  }

  function updateSource() {
    if (!state.meta) return;
    $('#source-meta').textContent = `${state.meta.count.toLocaleString('zh-CN')} 条 · 最新 ${state.meta.latest || '—'}`;
    $$('#dir-pills').forEach((el) => {
      el.innerHTML = (state.meta.bill_dirs || []).map((d) => `<span class="dir-pill">${esc(d)}/</span>`).join('');
    });
  }

  function updateHead() {
    const titles = { dashboard: '总览', ledger: '流水', import: '导入账单' };
    $('#page-title').textContent = titles[state.view] || '总览';
    if (state.view === 'import') {
      $('#page-sub').textContent = '扫描固定目录里的微信 / 支付宝账单，预览后入账';
      return;
    }
    const period = state.month ? `${state.year} 年 ${state.month} 月` : `${state.year} 年全年`;
    const person = state.person || '全部成员';
    $('#page-sub').textContent = `${period} · ${person}${state.excludeTransfer ? ' · 已排除转账' : ''}${state.view === 'ledger' && state.tx.day ? ' · 正在核对重复项' : ''}`;
  }

  function setView(view) {
    if (state.view === view) {
      if (view === 'ledger') loadTransactions();
      if (view === 'import') loadScan(true);
      return;
    }
    if (view !== 'ledger' && state.tx.day) clearExactFilter();
    state.view = view;
    $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
    $$('.view').forEach((section) => section.classList.toggle('hidden', section.id !== 'view-' + view));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    updateHead();
    if (view === 'ledger') loadTransactions();
    if (view === 'import') loadScan(true);
    setTimeout(() => {
      Object.values(state.charts).forEach((chart) => chart && chart.resize());
    }, 60);
  }

  function currentPeriodText() {
    return state.month ? `${state.year}年${state.month}月` : `${state.year}年`;
  }

  /* ------------------------------------------------------------------ */
  /* 总览                                                               */
  /* ------------------------------------------------------------------ */

  async function loadDashboard() {
    if (!state.meta) return;
    const seq = ++state.dashboardSeq;
    const params = new URLSearchParams({
      year: state.year,
      month: String(state.month || 0),
      person: state.person,
      exclude_transfer: state.excludeTransfer ? '1' : '0'
    });
    try {
      const data = await api('/api/dashboard?' + params.toString());
      if (seq !== state.dashboardSeq) return;
      state.dashboard = data;
      renderDashboard(data);
      updateHead();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderDashboard(data) {
    const kpi = data.kpi;
    const periodLabel = state.month ? `${state.year}年${state.month}月` : `${state.year}年`;
    setMoney($('#kpi-expense'), kpi.expense);
    setMoney($('#kpi-income'), kpi.income);
    setMoney($('#kpi-net'), kpi.net);
    setMoney($('#kpi-avg'), kpi.avg_day);
    $('#kpi-net').classList.toggle('negative', kpi.net < 0);
    $('#kpi-net').classList.toggle('positive', kpi.net > 0);
    $('#kpi-count').textContent = `${kpi.count.toLocaleString('zh-CN')} 笔流水`;
    $('#kpi-compare').textContent = state.month ? '较上月' : '较去年';

    const deltaEl = $('#kpi-delta');
    deltaEl.className = 'delta';
    if (kpi.delta === null || kpi.delta === undefined) {
      deltaEl.textContent = '暂无对比';
    } else {
      const rising = kpi.delta > 0;
      deltaEl.textContent = (rising ? '+' : '') + kpi.delta.toFixed(1) + '%';
      deltaEl.classList.add(rising ? 'up' : 'down');
    }
    $('#kpi-income-hint').textContent = state.excludeTransfer ? '已排除转账类收入' : '含红包与收款';

    renderQuality(data.quality, periodLabel);
    renderTrend(data.trend);
    renderCategories(data.categories, kpi.expense);
    renderDaily(data.daily, kpi.expense);
    renderMerchants(data.top_merchants);
    renderPersons(data.persons, kpi.expense);
    renderRecent(data.recent);
    $('#cat-period').textContent = periodLabel + (state.person ? ' · ' + state.person : '');
    $('#daily-period').textContent = data.daily.month
      ? `${state.year}年${data.daily.month}月${state.month ? '' : '（最近有数据月份）'}`
      : '暂无数据';
    $('#person-period').textContent = periodLabel;
  }

  function setMoney(el, value) {
    const target = Number(value) || 0;
    const start = Number(el.dataset.value || 0);
    el.dataset.value = String(target);
    if (el._moneyRaf) {
      cancelAnimationFrame(el._moneyRaf);
      el._moneyRaf = null;
    }
    if (document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = money(target);
      return;
    }
    const started = performance.now();
    const duration = 420;
    function tick(now) {
      const t = Math.min((now - started) / duration, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = money(start + (target - start) * eased);
      if (t < 1) {
        el._moneyRaf = requestAnimationFrame(tick);
      } else {
        el._moneyRaf = null;
      }
    }
    el._moneyRaf = requestAnimationFrame(tick);
  }

  function renderQuality(quality, periodLabel) {
    const strip = $('#quality-strip');
    const chips = [];
    if (quality.other_ratio >= 12) {
      chips.push(`<span class="strip-chip warn">未细分（其他） ${quality.other_ratio}% · ${moneyShort(quality.other_amount)}</span>`);
    }
    if (quality.dup_extra > 0) {
      chips.push(`<button class="strip-chip warn" type="button" data-duplicates title="体检包含转账类；动态回放默认排除转账，所以两处重复数字可能不同">疑似重复 ${quality.dup_extra} 笔</button>`);
    }
    if (quality.transfer_amount > 0) {
      chips.push(`<span class="strip-chip">${state.excludeTransfer ? '已排除转账' : '转账类'} ${moneyShort(quality.transfer_amount)}</span>`);
    }
    if (!chips.length) {
      strip.hidden = true;
      strip.innerHTML = '';
      return;
    }
    strip.hidden = false;
    strip.innerHTML = `<span class="strip-title">数据体检 · ${esc(periodLabel)}</span>${chips.join('')}` +
      (quality.other_ratio >= 12 ? '<button class="strip-action" type="button" data-unclassified>去看未细分</button>' : '');
  }

  function ensureChart(id) {
    if (!window.echarts) return null;
    if (!state.charts[id]) {
      const el = document.getElementById(id);
      if (!el) return null;
      state.charts[id] = window.echarts.init(el, null, { renderer: 'canvas' });
    }
    return state.charts[id];
  }

  function emptyChart(chart, text) {
    chart.clear();
    chart.setOption({
      graphic: [{ type: 'text', left: 'center', top: 'middle', style: { text: text || '暂无数据', fill: '#95a198', fontSize: 12 } }]
    });
  }

  function renderTrend(trend) {
    const chart = ensureChart('trend-chart');
    if (!chart) return;
    if (!trend.expense.some((v) => v > 0) && !trend.income.some((v) => v > 0)) {
      emptyChart(chart);
      return;
    }
    chart.setOption({
      textStyle: { fontFamily: 'PingFang SC, Microsoft YaHei, sans-serif' },
      grid: { left: 4, right: 10, top: 30, bottom: 0, containLabel: true },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(20,36,29,.94)',
        borderWidth: 0,
        padding: [8, 11],
        textStyle: { color: '#eef5f0', fontSize: 11 },
        formatter: (params) => {
          const lines = params.map((p) => `${p.marker}${p.seriesName} ${money(p.value)}`);
          return `<b>${params[0].axisValue}</b><br/>${lines.join('<br/>')}`;
        }
      },
      legend: { show: false },
      xAxis: {
        type: 'category',
        data: trend.months,
        axisLine: { lineStyle: { color: '#e4e9e3' } },
        axisTick: { show: false },
        axisLabel: { color: '#95a198', fontSize: 10 }
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#f0f3ef' } },
        axisLabel: {
          color: '#95a198', fontSize: 10,
          formatter: (value) => value >= 10000 ? (value / 10000) + '万' : value
        }
      },
      series: [
        {
          name: '支出', type: 'bar', data: trend.expense, barWidth: 13,
          itemStyle: { color: '#1d5f4e', borderRadius: [4, 4, 0, 0] },
          emphasis: { itemStyle: { color: '#2f7d68' } }
        },
        {
          name: '收入', type: 'line', data: trend.income, smooth: true, symbol: 'circle', symbolSize: 6,
          lineStyle: { width: 2, color: '#bd8a33' },
          itemStyle: { color: '#bd8a33' },
          areaStyle: {
            color: new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: 'rgba(189,138,51,.16)' },
              { offset: 1, color: 'rgba(189,138,51,0)' }
            ])
          }
        }
      ]
    }, true);
    chart.off('click');
    chart.on('click', (params) => {
      if (params.componentType === 'series' && typeof params.dataIndex === 'number') {
        state.month = params.dataIndex + 1;
        state.tx.page = 1;
        $('#month-select').value = String(state.month);
        loadDashboard();
        if (state.view === 'ledger') loadTransactions();
      }
    });
  }

  function renderCategories(categories, totalExpense) {
    const chart = ensureChart('category-chart');
    const legend = $('#category-legend');
    $('#donut-total').textContent = moneyShort(totalExpense);
    if (!chart) return;
    if (!categories.length || totalExpense <= 0) {
      emptyChart(chart);
      legend.innerHTML = '<div class="empty-state" style="padding:16px">本期没有支出</div>';
      return;
    }
    const data = categories.map((cat, i) => ({
      name: cat.name,
      value: cat.amount,
      itemStyle: { color: categoryColor(cat.name, i) }
    }));
    chart.setOption({
      tooltip: {
        trigger: 'item',
        backgroundColor: 'rgba(20,36,29,.94)', borderWidth: 0, padding: [8, 11],
        textStyle: { color: '#eef5f0', fontSize: 11 },
        formatter: (p) => `${p.marker}${esc(p.name)}<br/>${money(p.value)} · ${p.percent}%`
      },
      series: [{
        type: 'pie',
        radius: ['62%', '85%'],
        center: ['50%', '48%'],
        avoidLabelOverlap: true,
        itemStyle: { borderColor: '#fff', borderWidth: 3, borderRadius: 5 },
        label: { show: false },
        labelLine: { show: false },
        data: data
      }]
    }, true);
    chart.off('click');
    chart.on('click', (params) => {
      state.tx.category = params.name;
      state.tx.q = '';
      state.tx.page = 1;
      $('#tx-search').value = '';
      $('#tx-category').value = params.name;
      setView('ledger');
    });

    const max = Math.max(...categories.map((c) => c.amount), 1);
    legend.innerHTML = categories.slice(0, 6).map((cat, i) => {
      const color = categoryColor(cat.name, i);
      return `<div class="cat-row" data-cat="${esc(cat.name)}">
        <span class="cat-swatch" style="background:${color}"></span>
        <span class="cat-name" title="${esc(cat.subs.map((s) => s.name).join(' / '))}">${esc(cat.name)}</span>
        <span class="cat-ratio">${cat.ratio}%</span>
        <span class="cat-amount">${money(cat.amount)}</span>
        <span class="cat-bar"><i style="width:${Math.max(cat.amount / max * 100, 3)}%;background:${color}"></i></span>
      </div>`;
    }).join('');
  }

  function renderDaily(daily, totalExpense) {
    const chart = ensureChart('daily-chart');
    if (!chart) return;
    if (!daily.days.length || totalExpense <= 0) {
      emptyChart(chart);
      $('#daily-peak').textContent = '暂无数据';
      return;
    }
    const max = Math.max(...daily.amount, 0);
    const maxIndex = daily.amount.indexOf(max);
    $('#daily-peak').textContent = max > 0
      ? `峰值 ${daily.month}/${maxIndex + 1} · ${money(max)}`
      : '本月暂无支出';
    chart.setOption({
      grid: { left: 4, right: 10, top: 22, bottom: 0, containLabel: true },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(20,36,29,.94)', borderWidth: 0, padding: [8, 11],
        textStyle: { color: '#eef5f0', fontSize: 11 },
        formatter: (params) => `${daily.month}月${params[0].axisValue}<br/>${money(params[0].value)}`
      },
      xAxis: {
        type: 'category',
        data: daily.days.map((d) => d + '日'),
        axisLine: { lineStyle: { color: '#e4e9e3' } },
        axisTick: { show: false },
        axisLabel: { color: '#95a198', fontSize: 10, interval: Math.max(Math.floor(daily.days.length / 7), 0) }
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: '#f0f3ef' } },
        axisLabel: {
          color: '#95a198', fontSize: 10,
          formatter: (value) => value >= 10000 ? (value / 10000) + '万' : value
        }
      },
      series: [{
        type: 'bar',
        data: daily.amount.map((value, index) => ({
          value,
          itemStyle: { color: index === maxIndex ? '#bd8a33' : '#2f7d68' }
        })),
        barWidth: '52%',
        itemStyle: { borderRadius: [4, 4, 0, 0] },
        markLine: {
          silent: true,
          symbol: 'none',
          data: [{ type: 'average', name: '日均' }],
          lineStyle: { color: '#d9c9a7', type: 'dashed', width: 1 },
          label: { position: 'insideStartTop', formatter: '日均 ¥{c}', color: '#a3833f', fontSize: 10 }
        }
      }]
    }, true);
  }

  function renderMerchants(merchants) {
    const box = $('#merchant-list');
    if (!merchants.length) {
      box.innerHTML = '<div class="empty-state" style="padding:24px">本期没有支出</div>';
      return;
    }
    const max = Math.max(...merchants.map((m) => m.amount), 1);
    box.innerHTML = merchants.map((m, i) => `
      <div class="merchant-row">
        <span class="merchant-rank">${String(i + 1).padStart(2, '0')}</span>
        <span class="merchant-name"><b title="${esc(m.name)}">${esc(m.name)}</b><small>${m.count} 笔</small></span>
        <span class="merchant-amount">${money(m.amount)}</span>
        <span class="merchant-bar"><i style="width:${Math.max(m.amount / max * 100, 4)}%"></i></span>
      </div>`).join('');
  }

  function renderPersons(persons, totalExpense) {
    const box = $('#person-list');
    if (!persons.length) {
      box.innerHTML = '<div class="empty-state" style="padding:24px">暂无数据</div>';
      return;
    }
    box.innerHTML = persons.map((p, i) => {
      const share = totalExpense > 0 ? p.expense / totalExpense * 100 : 0;
      const initial = (p.name || '?').slice(0, 1);
      return `<div class="person-row">
        <span class="avatar ${i % 2 ? 'alt' : ''}">${esc(initial)}</span>
        <div class="person-main">
          <div class="person-top"><span class="person-name">${esc(p.name)}</span><span class="person-amount">${money(p.expense)}</span></div>
          <div class="person-meta"><span>支出占比 ${share.toFixed(1)}%</span><span>收入 ${moneyShort(p.income)} · ${p.count} 笔</span></div>
          <div class="person-bar ${i % 2 ? 'alt' : ''}"><i style="width:${Math.max(share, 2)}%"></i></div>
        </div>
      </div>`;
    }).join('');
  }

  function renderRecent(records) {
    const tbody = $('#recent-table tbody');
    if (!records.length) {
      tbody.innerHTML = '<tr><td colspan="5"><div class="empty-state"><b>本期还没有记录</b>点击右上角「记一笔」开始</div></td></tr>';
      return;
    }
    putRecords(records);
    tbody.innerHTML = records.map((r) => `
      <tr data-open-row="${r._row}" style="cursor:pointer">
        <td class="date-cell">${esc(r.日期.slice(5))}</td>
        <td><span class="pill cat-${esc(r.类别)}">${esc(r.类别)}</span><span class="sub-pill">${esc(r.子类别)}</span></td>
        <td class="note-cell" title="${esc(r.备注)}">${esc(r.备注 || '—')}${r.transfer ? '<span class="transfer-tag">划转</span>' : ''}</td>
        <td class="num"><span class="amount ${r.收支类型 === '收入' ? 'income' : 'expense'}">${money(r.金额)}</span></td>
        <td><span class="person-tag"><i class="person-dot ${r.记录人 === (state.meta.persons[1] || '') ? 'alt' : ''}"></i>${esc(r.记录人)}</span></td>
      </tr>`).join('');
  }

  /* ------------------------------------------------------------------ */
  /* 流水                                                               */
  /* ------------------------------------------------------------------ */

  async function loadTransactions() {
    if (!state.meta) return;
    renderExactFilter();
    const seq = ++state.txSeq;
    const params = new URLSearchParams({
      year: state.year,
      month: String(state.month || ''),
      person: state.person,
      exclude_transfer: state.excludeTransfer ? '1' : '0',
      include_transfer: state.tx.includeTransfer ? '1' : '0',
      category: state.tx.category,
      direction: state.tx.direction,
      q: state.tx.q,
      date: state.tx.day,
      amount: state.tx.amount,
      sort: state.tx.sort,
      page: String(state.tx.page),
      page_size: String(state.tx.size)
    });
    try {
      const data = await api('/api/transactions?' + params.toString());
      if (seq !== state.txSeq) return;
      renderTransactions(data);
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  function renderExactFilter() {
    const box = $('#tx-exact');
    if (!box) return;
    box.hidden = !state.tx.day;
    if (state.tx.day) {
      $('#tx-exact-label').textContent = `${state.tx.day} · ${money(state.tx.amount)}${state.tx.includeTransfer ? ' · 含转账' : ''}`;
    }
  }

  function clearExactFilter() {
    state.tx.day = '';
    state.tx.amount = '';
    state.tx.includeTransfer = false;
    renderExactFilter();
    updateHead();
  }

  function renderTransactions(data) {
    state.tx.pages = data.pages;
    state.tx.page = data.page;
    const tbody = $('#tx-body');
    $('#tx-summary').innerHTML = `共 <b>${data.total.toLocaleString('zh-CN')}</b> 笔 · ` +
      `支出 <b>${money(data.sum_expense)}</b> · 收入 <b>${money(data.sum_income)}</b>`;
    $('#tx-total').textContent = data.total
      ? `第 ${data.page} / ${data.pages} 页`
      : '没有匹配的记录';

    if (!data.items.length) {
      tbody.innerHTML = '<tr><td colspan="9"><div class="empty-state"><b>没有匹配的流水</b>换个筛选条件，或点右上角「记一笔」</div></td></tr>';
      renderPager($('#tx-pager'), 1, 1);
      return;
    }

    putRecords(data.items);
    tbody.innerHTML = data.items.map((r) => `
      <tr data-open-row="${r._row}">
        <td class="date-cell">${esc(r.日期)}</td>
        <td><span class="pill cat-${esc(r.类别)}">${esc(r.类别)}</span><span class="sub-pill">${esc(r.子类别)}</span></td>
        <td class="note-cell" title="${esc(r.备注)}">${esc(r.备注 || '—')}${r.transfer ? '<span class="transfer-tag">划转</span>' : ''}</td>
        <td class="num"><span class="amount ${r.收支类型 === '收入' ? 'income' : 'expense'}">${money(r.金额)}</span></td>
        <td>${esc(r.收支类型)}</td>
        <td>${esc(r.支付方式)}</td>
        <td><span class="person-tag"><i class="person-dot ${r.记录人 === (state.meta.persons[1] || '') ? 'alt' : ''}"></i>${esc(r.记录人)}</span></td>
        <td><span class="source-tag">${esc(r.来源)}</span></td>
        <td>
          <div class="row-actions">
            <button class="icon-btn" type="button" data-edit="${r._row}" title="编辑" aria-label="编辑">
              <svg viewBox="0 0 24 24"><path d="M4 20h4l10-10-4-4L4 16v4Z" stroke-linejoin="round"/><path d="m13.5 6.5 4 4"/></svg>
            </button>
            <button class="icon-btn danger" type="button" data-delete="${r._row}" title="删除" aria-label="删除">
              <svg viewBox="0 0 24 24"><path d="M5 7h14M9 7V5h6v2M7 7l1 13h8l1-13M10 11v6M14 11v6" stroke-linecap="round"/></svg>
            </button>
          </div>
        </td>
      </tr>`).join('');
    renderPager($('#tx-pager'), data.page, data.pages);
  }

  function renderPager(container, page, pages) {
    if (pages <= 1) { container.innerHTML = ''; return; }
    const btn = (label, target, active, disabled) =>
      `<button class="page-btn ${active ? 'active' : ''}" type="button" data-page="${target}" ${disabled ? 'disabled' : ''}>${label}</button>`;
    const wanted = new Set([1, pages, page - 1, page, page + 1]);
    const nums = Array.from(wanted).filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
    let html = btn('‹', page - 1, false, page === 1);
    let last = 0;
    nums.forEach((n) => {
      if (last && n - last > 1) html += '<span class="page-btn" style="border:0;background:none">…</span>';
      html += btn(String(n), n, n === page, false);
      last = n;
    });
    html += btn('›', page + 1, false, page >= pages);
    container.innerHTML = html;
  }

  /* ------------------------------------------------------------------ */
  /* 新增 / 编辑                                                        */
  /* ------------------------------------------------------------------ */

  function categoryList() {
    return (state.meta && state.meta.categories) || [];
  }

  function subcategoriesOf(cat) {
    const found = categoryList().find((c) => c.name === cat);
    return found ? found.subs : [];
  }

  function fillCategoryOptions(select, direction, selected) {
    const base = direction === '收入'
      ? categoryList().filter((c) => c.name === '收入')
      : categoryList().filter((c) => c.name !== '收入');
    const list = base.slice();
    // 保留历史记录里的自定义分类，编辑时不能被下拉框悄悄改成第一项
    if (selected && !list.some((c) => c.name === selected)) {
      list.unshift({ name: selected, subs: [] });
    }
    select.innerHTML = list.map((c) => `<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
    if (selected && list.some((c) => c.name === selected)) select.value = selected;
  }

  function fillSubcategoryOptions(select, cat, selected) {
    const subs = subcategoriesOf(cat).slice();
    if (selected && !subs.includes(selected)) subs.unshift(selected);
    select.innerHTML = subs.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    if (selected && subs.includes(selected)) select.value = selected;
  }

  function openRecordModal(rec) {
    if (!state.meta) {
      toast('页面还在加载，请稍候再试', 'error');
      return;
    }
    const editing = !!rec;
    const direction = rec ? rec.收支类型 : '支出';
    const defaultDate = rec ? rec.日期 : todayLocal();
    const person = rec ? rec.记录人 : (state.person || (state.meta.persons[0] || ''));
    const category = rec ? rec.类别 : '日常生活';
    const subcategory = rec ? rec.子类别 : '餐饮';
    const payment = rec ? rec.支付方式 : '微信';
    const amount = rec ? Number(rec.金额).toFixed(2) : '';
    const note = rec ? rec.备注 : '';

    const persons = state.meta.persons.slice();
    if (person && !persons.includes(person)) persons.unshift(person);
    const personOptions = persons.map((p) =>
      `<option value="${esc(p)}" ${p === person ? 'selected' : ''}>${esc(p)}</option>`).join('');
    const payments = PAYMENTS.slice();
    if (payment && !payments.includes(payment)) payments.unshift(payment);
    const paymentOptions = payments.map((p) =>
      `<option value="${esc(p)}" ${p === payment ? 'selected' : ''}>${esc(p)}</option>`).join('');

    const html = `
      <div class="modal-head">
        <div><h3>${editing ? '编辑记录' : '记一笔'}</h3><p>${editing ? esc(rec.日期) + ' · ' + esc(rec.来源) : '手动补录一笔收支'}</p></div>
        <button class="modal-close" type="button" data-close aria-label="关闭">✕</button>
      </div>
      <div class="modal-body">
        <form id="tx-form">
          <div class="form-grid">
            <div class="field"><label>日期</label><input type="date" name="date" value="${esc(defaultDate)}" required></div>
            <div class="field"><label>金额（元）</label><input type="number" name="amount" min="0.01" step="0.01" value="${esc(amount)}" placeholder="0.00" required></div>
            <div class="field full"><label>收支类型</label>
              <div class="direction-toggle" id="form-direction">
                <button type="button" data-direction="支出" class="${direction === '支出' ? 'active' : ''}">支出</button>
                <button type="button" data-direction="收入" class="${direction === '收入' ? 'active' : ''}">收入</button>
              </div>
            </div>
            <div class="field"><label>类别</label><select name="category" id="form-category"></select></div>
            <div class="field"><label>子类别</label><select name="subcategory" id="form-subcategory"></select></div>
            <div class="field"><label>记录人</label><select name="person">${personOptions}</select></div>
            <div class="field"><label>支付方式</label><select name="payment">${paymentOptions}</select></div>
            <div class="field full"><label>备注</label><input type="text" name="note" maxlength="100" value="${esc(note)}" placeholder="例如：公司食堂 / 超市采购"></div>
          </div>
          <div class="hint" style="margin-top:8px">保存后会先备份 ledger.csv，再写回原文件。</div>
        </form>
      </div>
      <div class="modal-foot">
        ${editing ? '<button class="btn danger" type="button" id="form-delete">删除</button>' : ''}
        <span class="spacer"></span>
        <button class="btn" type="button" data-close>取消</button>
        <button class="btn primary" type="submit" form="tx-form">${editing ? '保存修改' : '添加记录'}</button>
      </div>`;

    openModal(html);
    const form = $('#tx-form');
    const catSelect = $('#form-category');
    const subSelect = $('#form-subcategory');
    let currentDirection = direction;

    fillCategoryOptions(catSelect, currentDirection, category);
    fillSubcategoryOptions(subSelect, catSelect.value, subcategory);

    $$('#form-direction button').forEach((btn) => {
      btn.addEventListener('click', () => {
        currentDirection = btn.dataset.direction;
        $$('#form-direction button').forEach((b) => b.classList.toggle('active', b === btn));
        fillCategoryOptions(catSelect, currentDirection, currentDirection === '收入' ? '收入' : '');
        fillSubcategoryOptions(subSelect, catSelect.value, '');
      });
    });
    catSelect.addEventListener('change', () => fillSubcategoryOptions(subSelect, catSelect.value, ''));

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      const fd = new FormData(form);
      const payload = {
        date: fd.get('date'),
        amount: fd.get('amount'),
        direction: currentDirection,
        category: fd.get('category'),
        subcategory: fd.get('subcategory'),
        person: fd.get('person'),
        payment: fd.get('payment'),
        note: fd.get('note'),
        source: editing ? rec.来源 : '手动'
      };
      const submit = $('.modal-foot .btn.primary');
      submit.disabled = true;
      submit.textContent = '保存中…';
      try {
        if (editing) {
          payload.row = rec._row;
          payload.expected = recordExpected(rec);
          await api('/api/transactions/update', { method: 'POST', body: payload });
          toast('已保存修改');
        } else {
          await api('/api/transactions', { method: 'POST', body: payload });
          toast('已添加一条记录');
        }
        closeModal();
        await refreshAfterWrite();
      } catch (err) {
        toast(err.message, 'error');
        submit.disabled = false;
        submit.textContent = editing ? '保存修改' : '添加记录';
      }
    });

    if (editing) {
      $('#form-delete').addEventListener('click', async () => {
        if (!window.confirm(`确定删除 ${rec.日期} 的这笔记录？`)) return;
        try {
          await api('/api/transactions/delete', { method: 'POST', body: { row: rec._row, expected: recordExpected(rec) } });
          toast('已删除');
          closeModal();
          await refreshAfterWrite();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }
  }

  async function refreshAfterWrite() {
    try {
      await loadMeta();
      await loadDashboard();
      if (state.view === 'ledger') await loadTransactions();
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 导入                                                               */
  /* ------------------------------------------------------------------ */

  async function loadScan(force) {
    if (state.scanLoaded && !force) return;
    const box = $('#file-list');
    if (!state.meta) {
      box.innerHTML = '<div class="empty-state"><b>页面还在加载</b>请稍后再打开导入页</div>';
      return;
    }
    box.innerHTML = '<div class="loading-block">正在扫描账单目录…</div>';
    try {
      const data = await api('/api/scan');
      state.scan = data;
      state.scanLoaded = true;
      renderFiles(data);
    } catch (err) {
      state.scanLoaded = false;
      box.innerHTML = `<div class="empty-state"><b>扫描失败</b>${esc(err.message)}</div>`;
      toast(err.message, 'error');
    }
  }

  function formatSize(bytes) {
    if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
    return bytes + ' B';
  }

  function renderFiles(data) {
    const box = $('#file-list');
    if (!data.files.length) {
      box.innerHTML = `<div class="empty-state"><b>没有找到账单文件</b>把「微信支付账单….xlsx」或「支付宝交易明细….csv」放进 raw_data/ 目录，再点重新扫描</div>`;
      return;
    }
    const personOptions = (person) => state.meta.persons.map((p) =>
      `<option value="${esc(p)}" ${p === person ? 'selected' : ''}>${esc(p)}</option>`).join('');

    box.innerHTML = data.files.map((file) => {
      const wechat = file.type === 'wechat';
      const icon = wechat
        ? '<svg viewBox="0 0 24 24"><path d="M4 6.5C4 4.6 5.9 3 8.2 3c2.1 0 3.9 1.3 4.2 3 .2.8-.5 1.5-1.3 1.5H8.5c-.8 0-1.4.5-1.4 1.2 0 .8.7 1.3 1.5 1.3h.8c1 0 1.6.7 1.4 1.5-.3 1.7-1.9 3-3.9 3C5.3 14.5 4 12.9 4 11V6.5Z" fill="currentColor" stroke="none"/><path d="M13 9.5c0-1.9 1.9-3.5 4.2-3.5S21.5 7.6 21.5 9.5 19.6 13 17.3 13c-.5 0-1 0-1.5-.2l-2 1 .6-1.7c-.8-.7-1.4-1.6-1.4-2.6Z" fill="currentColor" stroke="none"/></svg>'
        : '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18M16 15h2" stroke-linecap="round"/></svg>';
      const status = file.imported
        ? `<span class="status-chip ok">已通过面板导入 · ${file.imported_added} 条</span>`
        : '<span class="status-chip">待检查</span>';
      return `<article class="file-card" data-path="${esc(file.path)}" data-person="${esc(file.person)}">
        <div class="file-icon ${wechat ? 'wechat' : 'alipay'}">${icon}</div>
        <div class="file-main">
          <div class="file-name" title="${esc(file.name)}">${esc(file.name)}</div>
          <div class="file-meta">
            <span>${wechat ? '微信支付' : '支付宝'}账单</span>
            <span>${formatSize(file.size)}</span>
            <span>修改于 ${esc(file.mtime)}</span>
            <span>${esc(file.path)}</span>
          </div>
        </div>
        <div class="file-side">
          <select class="file-person" aria-label="记录人">${personOptions(file.person)}</select>
          ${status}
          <button class="btn" type="button" data-preview>预览</button>
        </div>
      </article>`;
    }).join('');
  }

  async function openPreview(card) {
    const path = card.dataset.path;
    const person = card.querySelector('.file-person').value || card.dataset.person;
    const name = card.querySelector('.file-name').textContent;
    state.pendingImport = { path, person };
    const token = openModal(`
      <div class="modal-head"><div><h3>导入预览</h3><p>${esc(name)}</p></div>
      <button class="modal-close" type="button" data-close aria-label="关闭">✕</button></div>
      <div class="modal-body"><div class="loading-block">正在解析账单并比对账本…</div></div>`, true);
    try {
      const data = await api('/api/preview', { method: 'POST', body: { path, person } });
      if (token !== state.modalSeq) return;
      state.pendingImport.data = data;
      renderPreview(name, data);
    } catch (err) {
      if (token !== state.modalSeq) return;
      openModal(`
        <div class="modal-head"><div><h3>导入预览</h3><p>${esc(name)}</p></div>
        <button class="modal-close" type="button" data-close aria-label="关闭">✕</button></div>
        <div class="modal-body"><div class="empty-state"><b>无法解析这份账单</b>${esc(err.message)}</div></div>
        <div class="modal-foot"><button class="btn" type="button" data-close>知道了</button></div>`, true);
    }
  }

  function renderPreview(name, data) {
    const sample = data.sample || [];
    const rows = sample.map((item) => `
      <tr>
        <td>${esc(item.date)}</td>
        <td title="${esc(item.note)}">${esc(item.note)}</td>
        <td class="num">${money(item.amount)}</td>
        <td>${item.exists ? '<span class="status-chip">已存在</span>' : '<span class="status-chip ok">新增</span>'}</td>
        <td>${esc(item.category)}</td>
      </tr>`).join('');
    const html = `
      <div class="modal-head">
        <div><h3>导入预览</h3><p>${esc(name)} · 记录人 ${esc(data.person)}</p></div>
        <button class="modal-close" type="button" data-close aria-label="关闭">✕</button>
      </div>
      <div class="modal-body">
        <div class="preview-summary">
          <div class="preview-stat"><span>账单交易</span><b>${data.total}</b></div>
          <div class="preview-stat"><span>账本中已存在</span><b>${data.existing}</b></div>
          <div class="preview-stat highlight"><span>可新增</span><b>${data.new}</b></div>
        </div>
        <div class="preview-meta">
          <span>${esc(data.range || '—')}</span>
          <span>支出 ${money(data.expense)}</span>
          <span>收入 ${money(data.income)}</span>
          <span>预览前 ${sample.length} 条</span>
          ${data.registry && data.registry.imported_at ? `<span>上次通过面板导入：${esc(data.registry.imported_at)}</span>` : ''}
        </div>
        <div class="preview-table-wrap">
          <table class="preview-table">
            <thead><tr><th>日期</th><th>备注</th><th class="num">金额</th><th>状态</th><th>分类</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="5" style="text-align:center;color:#95a198">没有可预览的记录</td></tr>'}</tbody>
          </table>
        </div>
        <div class="mode-choice">
          <label class="mode-option">
            <input type="radio" name="import-mode" value="new" checked>
            <span><b>只导入新增（推荐）</b><small>跳过账本中已存在的 ${data.existing} 条，不会产生重复</small></span>
          </label>
          <label class="mode-option">
            <input type="radio" name="import-mode" value="all">
            <span><b>全部导入</b><small>包含已存在的 ${data.existing} 条，可能造成重复统计</small></span>
          </label>
        </div>
        <div class="warn-box">
          <svg viewBox="0 0 24 24"><path d="M12 9v5M12 17h.01M10.3 4.6 2.8 18a1.6 1.6 0 0 0 1.4 2.4h15.6a1.6 1.6 0 0 0 1.4-2.4L13.7 4.6a1.6 1.6 0 0 0-2.8 0Z" stroke-linecap="round" stroke-linejoin="round"/></svg>
          <span>导入前会自动备份 ledger.csv；导入结果仍写入原来的账本，现有 Excel 脚本无需改动。</span>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" type="button" data-close>取消</button>
        <button class="btn primary" type="button" id="confirm-import" ${data.new === 0 ? 'disabled' : ''}>导入 ${data.new} 条</button>
      </div>`;
    openModal(html, true);
    updateImportButton();
    $$('input[name="import-mode"]').forEach((radio) => radio.addEventListener('change', updateImportButton));
    $('#confirm-import').addEventListener('click', confirmImport);
  }

  function updateImportButton() {
    const data = state.pendingImport && state.pendingImport.data;
    const button = $('#confirm-import');
    if (!data || !button) return;
    const mode = ($('input[name="import-mode"]:checked') || {}).value || 'new';
    const count = mode === 'all' ? data.total : data.new;
    button.textContent = count > 0 ? `导入 ${count} 条` : '没有可导入记录';
    button.disabled = count <= 0;
  }

  async function confirmImport() {
    const pending = state.pendingImport;
    if (!pending || !pending.data) return;
    const mode = ($('input[name="import-mode"]:checked') || {}).value || 'new';
    const button = $('#confirm-import');
    button.disabled = true;
    button.textContent = '导入中…';
    try {
      const result = await api('/api/import', {
        method: 'POST',
        body: { path: pending.path, person: pending.person, mode }
      });
      toast(`已导入 ${result.added} 条` + (result.existing ? `，跳过 ${result.existing} 条已存在` : ''));
      closeModal();
      state.scanLoaded = false;
      await loadMeta();
      await loadDashboard();
      await loadScan(true);
      if (state.view === 'ledger') await loadTransactions();
    } catch (err) {
      toast(err.message, 'error');
      button.disabled = false;
      updateImportButton();
    }
  }

  async function openDuplicates() {
    const token = openModal(`
      <div class="modal-head"><div><h3>疑似重复</h3><p>正在比对当前筛选范围内的流水…</p></div>
      <button class="modal-close" type="button" data-close aria-label="关闭">✕</button></div>
      <div class="modal-body"><div class="loading-block">正在查找重复记录…</div></div>`, true);
    const params = new URLSearchParams({
      year: state.year,
      month: String(state.month || ''),
      person: state.person
    });
    try {
      const data = await api('/api/duplicates?' + params.toString());
      if (token !== state.modalSeq) return;
      const groups = data.groups.map((g) => `
        <div class="dup-group">
          <div class="dup-head">
            <b>${esc(g.date)} · ${money(g.amount)}</b>
            <span>${esc(g.person)} · ${g.count} 笔</span>
          </div>
          <p class="dup-note">${esc(g.note || '—')}</p>
          <div class="dup-chips">${g.rows.map((r) => `<span>${esc(r.来源 || '—')} · 第 ${r._row + 1} 条</span>`).join('')}</div>
          <div class="dup-foot">
            <button class="btn small" type="button" data-dup-locate="${esc((g.note || '').slice(0, 24))}" data-dup-direction="${esc(g.direction)}" data-dup-date="${esc(g.date)}" data-dup-amount="${g.amount}">去流水核对 →</button>
          </div>
        </div>`).join('');
      openModal(`
        <div class="modal-head"><div><h3>疑似重复</h3><p>当前范围共 ${data.total_groups} 组 · 多出 ${data.extra} 笔 · 判定规则：${esc(data.rule)}</p></div>
        <button class="modal-close" type="button" data-close aria-label="关闭">✕</button></div>
        <div class="modal-body">
          <div class="dup-hint">规则相同的记录可能是重复导入，也可能是同日同价的两笔真实消费。请逐组核对，确认后再在流水中删除多余记录。</div>
          <div class="dup-list">${groups || '<div class="empty-state"><b>当前范围没有疑似重复</b>数据很干净</div>'}</div>
        </div>
        <div class="modal-foot"><button class="btn" type="button" data-close>关闭</button></div>`, true);
    } catch (err) {
      if (token !== state.modalSeq) return;
      openModal(`
        <div class="modal-head"><div><h3>无法读取重复记录</h3><p>${esc(err.message)}</p></div>
        <button class="modal-close" type="button" data-close aria-label="关闭">✕</button></div>
        <div class="modal-foot"><button class="btn" type="button" data-close>知道了</button></div>`, true);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 弹层 / 事件                                                        */
  /* ------------------------------------------------------------------ */

  function openModal(html, wide) {
    const root = $('#modal-root');
    state.modalSeq += 1;
    root.hidden = false;
    root.innerHTML = `<div class="modal-backdrop" data-close></div><div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
    document.body.classList.add('modal-open');
    const close = root.querySelector('.modal-close');
    if (close) close.focus();
    return state.modalSeq;
  }

  function closeModal() {
    const root = $('#modal-root');
    state.modalSeq += 1;
    root.hidden = true;
    root.innerHTML = '';
    document.body.classList.remove('modal-open');
    state.pendingImport = null;
  }

  /* ------------------------------------------------------------------ */
  /* 动态回放模式                                                       */
  /* ------------------------------------------------------------------ */

  function readPlaybackPrefs() {
    try {
      return JSON.parse(localStorage.getItem(PLAYBACK_KEY) || '{}') || {};
    } catch (err) {
      return {};
    }
  }

  function savePlaybackPrefs() {
    const pb = state.playback;
    try {
      localStorage.setItem(PLAYBACK_KEY, JSON.stringify({
        month: pb.month == null ? 0 : pb.month,
        lastSingleMonth: pb.lastSingleMonth || null,
        speed: pb.speed,
        dedupe: pb.dedupe !== false,
        category: pb.category || ''
      }));
    } catch (err) {
      /* localStorage 不可用时静默降级 */
    }
  }

  function populatePlaybackMonths() {
    const select = $('#playback-month');
    if (!select) return;
    const months = state.meta && Array.isArray(state.meta.months) ? state.meta.months : [];
    select.innerHTML = months.length
      ? months.map((month) => `<option value="${month}">${month}月</option>`).join('')
      : '<option value="">—</option>';
  }

  function playbackSingleMonth() {
    const pb = state.playback;
    if (pb.lastSingleMonth) return Number(pb.lastSingleMonth);
    if (state.month) return Number(state.month);
    const months = state.meta && Array.isArray(state.meta.months) ? state.meta.months : [];
    return months.length ? Number(months[months.length - 1]) : new Date().getMonth() + 1;
  }

  function syncPlaybackSpeed() {
    $$('#playback-speed button').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.speed) === state.playback.speed);
    });
  }

  function syncPlaybackPeriod() {
    const pb = state.playback;
    const raw = pb.month == null ? (state.month || 0) : pb.month;
    const month = Number(raw) || 0;
    $$('#playback-period button').forEach((btn) => {
      const single = btn.dataset.month === 'single';
      btn.classList.toggle('active', single ? month !== 0 : month === 0);
    });
    const select = $('#playback-month');
    if (select) {
      select.hidden = month === 0;
      select.disabled = month === 0;
      if (month !== 0) {
        const value = String(month);
        if (Array.from(select.options).some((option) => option.value === value)) {
          select.value = value;
        }
      }
    }
  }

  function updatePlaybackCategoryChip() {
    const chip = $('#playback-category-chip');
    if (!chip) return;
    const category = state.playback.category;
    chip.hidden = !category;
    chip.textContent = category ? `仅看 ${category} ×` : '';
    chip.title = category ? '点击取消分类聚焦' : '';
  }

  async function openPlayback() {
    const root = $('#playback-root');
    if (!root) return;
    if (!state.meta) {
      toast('页面还在加载，请稍候再试', 'error');
      return;
    }
    root.hidden = false;
    document.body.classList.add('mode-open');
    const pb = state.playback;
    pb.index = 0;
    pb.playing = false;

    const prefs = readPlaybackPrefs();
    const queryMonth = new URLSearchParams(window.location.search).get('month');
    const months = state.meta && Array.isArray(state.meta.months) ? state.meta.months.map(Number) : [];
    const queryMonthNo = queryMonth == null ? null : Number(queryMonth);
    const queryValid = queryMonthNo === 0 || (Number.isInteger(queryMonthNo) && months.includes(queryMonthNo));
    const savedMonth = prefs.month == null ? null : Number(prefs.month);
    const savedValid = savedMonth === 0 || (Number.isFinite(savedMonth) && months.includes(savedMonth));
    pb.month = queryValid
      ? queryMonthNo
      : (savedValid ? savedMonth : (state.month || 0));
    const savedLast = Number(prefs.lastSingleMonth);
    const fallbackLast = pb.month > 0 ? pb.month : (state.month ? Number(state.month) : null);
    pb.lastSingleMonth = months.includes(savedLast)
      ? savedLast
      : (months.includes(Number(fallbackLast)) ? Number(fallbackLast) : null);
    if (pb.month > 0 && months.includes(pb.month)) pb.lastSingleMonth = pb.month;
    pb.speed = [1, 2, 4].includes(Number(prefs.speed)) ? Number(prefs.speed) : 1;
    pb.dedupe = prefs.dedupe !== false;
    pb.category = typeof prefs.category === 'string' ? prefs.category : '';
    pb.chartCategory = null;

    populatePlaybackMonths();
    clearInterval(pb.timer);
    pb.timer = null;
    $('#playback-dedupe').checked = pb.dedupe;
    syncPlaybackPeriod();
    syncPlaybackSpeed();
    updatePlaybackCategoryChip();
    hidePlaybackHover();
    $('#playback-loading').hidden = false;
    $('#playback-stage').hidden = true;
    $('#playback-empty').hidden = true;
    $('#playback-controls').hidden = true;
    await loadPlayback();
  }

  function updatePlaybackText() {
    const pb = state.playback;
    const data = pb.data;
    if (!data) return;
    const subtitle = [
      data.period,
      state.person || '全部成员',
      data.exclude_transfer ? '已排除转账' : '含转账',
      data.dedupe ? '去重口径' : '原始账本'
    ];
    if (pb.category) subtitle.push(`仅看 ${pb.category}`);
    $('#playback-sub').textContent = subtitle.join(' · ');
    const note = data.dedupe
      ? `已去重 ${data.dropped} 笔；按日期、金额、收支、记录人和备注前 24 字判断，可能误删同日同价的真实消费。`
      : '当前按原始账本播放，未做重复剔除。';
    $('#playback-note').textContent = pb.category ? `分类聚焦：${pb.category}；${note}` : note;
  }

  async function loadPlayback() {
    const pb = state.playback;
    const seq = ++pb.seq;
    const params = new URLSearchParams({
      year: state.year,
      month: String(pb.month == null ? (state.month || 0) : pb.month),
      person: state.person,
      exclude_transfer: state.excludeTransfer ? '1' : '0',
      dedupe: pb.dedupe === false ? '0' : '1'
    });
    try {
      const data = await api('/api/playback?' + params.toString());
      if (seq !== pb.seq) return;
      pb.data = data;
      pb.frames = data.frames || [];
      if (pb.category && !pb.frames.some((frame) => (frame.categories || []).some((cat) => cat.name === pb.category))) {
        pb.category = '';
        savePlaybackPrefs();
      }
      $('#playback-loading').hidden = true;
      if (!pb.frames.length) {
        $('#playback-stage').hidden = true;
        $('#playback-controls').hidden = true;
        $('#playback-empty').hidden = false;
        $('#playback-sub').textContent = data.message || '当前筛选范围没有数据';
        updatePlaybackCategoryChip();
        return;
      }
      $('#playback-empty').hidden = true;
      $('#playback-stage').hidden = false;
      $('#playback-controls').hidden = false;
      updatePlaybackText();
      $('#playback-range').max = String(pb.frames.length - 1);
      $('#playback-range').value = '0';
      $('#playback-start').textContent = pb.frames[0].label;
      $('#playback-end').textContent = pb.frames[pb.frames.length - 1].label;
      pb.index = 0;
      pb.chartCategory = null;
      syncPlaybackPeriod();
      syncPlaybackSpeed();
      updatePlaybackCategoryChip();
      renderPlaybackFrame(0);
      const chart = ensureChart('playback-chart');
      if (chart) {
        chart.clear();
        renderPlaybackChart();
        setTimeout(() => chart.resize(), 80);
      }
    } catch (err) {
      if (seq !== pb.seq) return;
      $('#playback-loading').hidden = true;
      $('#playback-stage').hidden = true;
      $('#playback-controls').hidden = true;
      $('#playback-empty').hidden = false;
      $('#playback-sub').textContent = '读取回放数据失败：' + err.message;
    }
  }

  function playbackCategoryEntry(frame, name) {
    if (!name) return null;
    return (frame.categories || []).find((cat) => cat.name === name) || null;
  }

  function playbackFrameExpense(frame) {
    const pb = state.playback;
    if (!pb.category) return frame.expense;
    const cat = playbackCategoryEntry(frame, pb.category);
    return cat ? cat.amount : 0;
  }

  function playbackFrameCount(frame) {
    const pb = state.playback;
    if (!pb.category) return frame.count;
    const cat = playbackCategoryEntry(frame, pb.category);
    return cat ? (cat.count || 0) : 0;
  }

  function playbackDailyExpense(index) {
    const pb = state.playback;
    const frame = pb.frames[index];
    if (!pb.category) return frame.daily_expense;
    const current = playbackFrameExpense(frame);
    const previous = index > 0 ? playbackFrameExpense(pb.frames[index - 1]) : 0;
    return Math.max(current - previous, 0);
  }

  function playbackDailyCount(index) {
    const pb = state.playback;
    const frame = pb.frames[index];
    if (!pb.category) return frame.daily_count;
    const current = playbackFrameCount(frame);
    const previous = index > 0 ? playbackFrameCount(pb.frames[index - 1]) : 0;
    return Math.max(current - previous, 0);
  }

  function renderPlaybackFrame(index) {
    const pb = state.playback;
    const frame = pb.frames[index];
    if (!frame) return;
    pb.index = index;
    const focus = pb.category;
    const total = playbackFrameExpense(frame);
    const count = playbackFrameCount(frame);
    const modeMonth = pb.data && pb.data.mode === 'month';
    $('#playback-date').textContent = `${state.year}年${frame.label}`;
    $('#playback-total-label').textContent = focus ? '分类累计' : '累计支出';
    $('#playback-total').textContent = money(total);
    $('#playback-income').textContent = focus ? '—' : money(frame.income);
    const net = frame.income - frame.expense;
    const netEl = $('#playback-net');
    if (focus) {
      netEl.textContent = '—';
      netEl.classList.remove('negative');
    } else {
      netEl.textContent = money(net);
      netEl.classList.toggle('negative', net < 0);
    }
    $('#playback-count').textContent = count.toLocaleString('zh-CN');
    $('#playback-daily').textContent = money(playbackDailyExpense(index));
    $('#playback-tag').textContent = `${frame.label} · ${index + 1}/${pb.frames.length}`;
    $('#playback-daily-label').textContent = focus
      ? (modeMonth ? '当月分类' : '当日分类')
      : (modeMonth ? '当月支出' : '当日支出');
    $('#playback-range').value = String(index);
    hidePlaybackHover();
    renderPlaybackBars(frame);
    renderPlaybackChart();
    updatePlaybackButton();
  }

  function renderPlaybackBars(frame) {
    const pb = state.playback;
    const box = $('#playback-bars');
    let categories = (frame.categories || [])
      .filter((cat) => cat.amount > 0 || cat.name === pb.category)
      .slice(0, 6);
    if (pb.category && !categories.some((cat) => cat.name === pb.category)) {
      const selected = (frame.categories || []).find((cat) => cat.name === pb.category);
      if (selected) categories = [selected, ...categories].slice(0, 6);
    }
    if (!categories.length) {
      box.innerHTML = '<div class="playback-empty-inline">还没有支出</div>';
      updatePlaybackCategoryChip();
      return;
    }
    const max = Math.max(frame.expense, 1);
    box.innerHTML = categories.map((cat, index) => {
      const width = cat.amount > 0 ? Math.max(cat.amount / max * 100, 1.5) : 0;
      const active = pb.category === cat.name;
      return `<div class="playback-bar${active ? ' active' : ''}" data-category="${esc(cat.name)}" role="button" tabindex="0" aria-pressed="${active}">
        <div class="playback-bar-top">
          <span class="playback-rank">${String(index + 1).padStart(2, '0')}</span>
          <span class="playback-name">${esc(cat.name)}</span>
          <b>${money(cat.amount)}</b>
        </div>
        <div class="playback-track"><i style="width:${width.toFixed(2)}%"></i></div>
      </div>`;
    }).join('');
    updatePlaybackCategoryChip();
  }

  function renderPlaybackChart() {
    const pb = state.playback;
    const data = pb.data;
    if (!data || !pb.frames.length) return;
    const chart = ensureChart('playback-chart');
    if (!chart) return;
    const labels = pb.frames.map((frame) => frame.label);
    const expenses = pb.frames.map((frame, index) => index <= pb.index ? playbackFrameExpense(frame) : null);
    const incomes = pb.frames.map((frame, index) => pb.category || index > pb.index ? null : frame.income);
    const interval = data.mode === 'day' ? Math.max(0, Math.ceil(labels.length / 8) - 1) : 0;
    const total = pb.category
      ? pb.frames.reduce((max, frame) => Math.max(max, playbackFrameExpense(frame)), 0)
      : Math.max(Number(data.total_expense) || 0, Number(data.total_income) || 0);
    const frameDelay = (data.mode === 'month' ? 900 : 620) / (pb.speed || 1);
    const pow = Math.pow(10, Math.floor(Math.log10(Math.max(total, 1))));
    const rough = total / pow;
    const nice = rough <= 1 ? 1 : rough <= 2 ? 2 : rough <= 5 ? 5 : 10;
    const axisMax = Math.max(nice * pow, 1);
    if (pb.chartCategory !== pb.category) {
      chart.clear();
      pb.chartCategory = pb.category;
    }
    chart.setOption({
      animationDurationUpdate: Math.max(90, Math.min(280, frameDelay * 0.75)),
      animationEasingUpdate: 'cubicOut',
      grid: { left: 4, right: 10, top: 30, bottom: 4, containLabel: true },
      legend: {
        show: true, right: 4, top: 0, itemWidth: 11, itemHeight: 2,
        data: pb.category ? ['累计支出'] : ['累计支出', '累计收入'],
        textStyle: { color: 'rgba(237,244,239,.48)', fontSize: 9 }
      },
      tooltip: {
        trigger: 'axis',
        backgroundColor: 'rgba(8, 27, 20, .94)',
        borderWidth: 0,
        textStyle: { color: '#edf4ef', fontSize: 11 },
        axisPointer: { lineStyle: { color: 'rgba(237,244,239,.2)' } },
        valueFormatter: (value) => money(value)
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: labels,
        axisLine: { lineStyle: { color: 'rgba(237,244,239,.16)' } },
        axisTick: { show: false },
        axisLabel: {
          color: 'rgba(237,244,239,.38)', fontSize: 9, interval,
          hideOverlap: true
        }
      },
      yAxis: {
        type: 'value',
        min: 0,
        max: axisMax,
        splitNumber: 5,
        splitLine: { lineStyle: { color: 'rgba(237,244,239,.075)' } },
        axisLabel: {
          color: 'rgba(237,244,239,.34)', fontSize: 9,
          formatter: (value) => value >= 10000 ? (value / 10000).toFixed(value % 10000 === 0 ? 0 : 1) + '万' : value
        }
      },
      series: [
        {
          name: '累计支出',
          type: 'line',
          data: expenses,
          smooth: true,
          symbol: 'circle',
          symbolSize: 4,
          showSymbol: true,
          itemStyle: { color: '#8ccbb7' },
          connectNulls: false,
          lineStyle: { width: 2.2, color: '#8ccbb7' },
          areaStyle: {
            color: window.echarts && window.echarts.graphic
              ? new window.echarts.graphic.LinearGradient(0, 0, 0, 1, [
                { offset: 0, color: 'rgba(140,203,183,.32)' },
                { offset: 1, color: 'rgba(140,203,183,0)' }
              ])
              : 'rgba(140,203,183,.18)'
          }
        },
        {
          name: '累计收入',
          type: 'line',
          data: incomes,
          smooth: true,
          symbol: 'none',
          connectNulls: false,
          lineStyle: { width: 1.2, color: 'rgba(214,179,111,.65)' }
        }
      ]
    });
  }

  function hidePlaybackHover() {
    const hover = $('#playback-hover');
    if (hover) hover.hidden = true;
  }

  function showPlaybackHover(clientX) {
    const pb = state.playback;
    const range = $('#playback-range');
    const wrap = $('.playback-timeline');
    const hover = $('#playback-hover');
    if (!pb.frames.length || !range || !wrap || !hover) return;
    const rangeRect = range.getBoundingClientRect();
    if (!rangeRect.width) return;
    const ratio = Math.min(Math.max((clientX - rangeRect.left) / rangeRect.width, 0), 1);
    const index = Math.round(ratio * (pb.frames.length - 1));
    const frame = pb.frames[index];
    const expense = playbackDailyExpense(index);
    const count = playbackDailyCount(index);
    const period = pb.data && pb.data.mode === 'month' ? '当月' : '当日';
    hover.querySelector('b').textContent = `${state.year}年${frame.label}`;
    hover.querySelector('span').textContent = pb.category
      ? `分类${period}支出 ${money(expense)} · ${count} 笔`
      : `${period}支出 ${money(expense)} · ${count} 笔`;
    const wrapRect = wrap.getBoundingClientRect();
    const x = Math.min(Math.max(clientX - wrapRect.left, 40), Math.max(wrap.clientWidth - 40, 40));
    hover.style.left = `${x}px`;
    hover.hidden = false;
  }

  function togglePlaybackCategory(category) {
    if (!category) return;
    const pb = state.playback;
    pausePlayback();
    pb.category = pb.category === category ? '' : category;
    savePlaybackPrefs();
    updatePlaybackText();
    renderPlaybackFrame(pb.index);
  }

  function updatePlaybackButton() {
    const pb = state.playback;
    const btn = $('#playback-play');
    if (!btn) return;
    if (pb.playing) {
      btn.textContent = '❚❚';
      btn.setAttribute('aria-label', '暂停');
    } else if (pb.index >= pb.frames.length - 1 && pb.frames.length) {
      btn.textContent = '↻';
      btn.setAttribute('aria-label', '重播');
    } else {
      btn.textContent = '▶';
      btn.setAttribute('aria-label', '播放');
    }
  }

  function startPlaybackTimer() {
    const pb = state.playback;
    clearInterval(pb.timer);
    if (!pb.playing || !pb.frames.length) return;
    const delay = (pb.data && pb.data.mode === 'month' ? 900 : 620) / pb.speed;
    pb.timer = setInterval(() => {
      if (pb.index >= pb.frames.length - 1) {
        pausePlayback();
        return;
      }
      renderPlaybackFrame(pb.index + 1);
    }, delay);
  }

  function pausePlayback() {
    const pb = state.playback;
    clearInterval(pb.timer);
    pb.timer = null;
    pb.playing = false;
    updatePlaybackButton();
  }

  function togglePlayback() {
    const pb = state.playback;
    if (!pb.frames.length) return;
    if (pb.playing) {
      pausePlayback();
      return;
    }
    if (pb.index >= pb.frames.length - 1) {
      renderPlaybackFrame(0);
    }
    pb.playing = true;
    updatePlaybackButton();
    startPlaybackTimer();
  }

  function setPlaybackSpeed(speed) {
    const pb = state.playback;
    pb.speed = speed;
    syncPlaybackSpeed();
    savePlaybackPrefs();
    if (pb.playing) startPlaybackTimer();
  }

  function closePlayback() {
    pausePlayback();
    hidePlaybackHover();
    savePlaybackPrefs();
    const root = $('#playback-root');
    if (root) root.hidden = true;
    document.body.classList.remove('mode-open');
  }

  function bindEvents() {
    $('#nav').addEventListener('click', (event) => {
      const btn = event.target.closest('.nav-item');
      if (btn) setView(btn.dataset.view);
    });

    $('#playback-btn').addEventListener('click', openPlayback);
    $('#playback-close').addEventListener('click', closePlayback);
    $('#playback-period').addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-month]');
      if (!btn) return;
      const pb = state.playback;
      const next = btn.dataset.month === 'single' ? playbackSingleMonth() : 0;
      if (next === pb.month) return;
      pausePlayback();
      if (pb.month > 0) pb.lastSingleMonth = pb.month;
      pb.month = next;
      if (next > 0) pb.lastSingleMonth = next;
      pb.index = 0;
      syncPlaybackPeriod();
      savePlaybackPrefs();
      loadPlayback();
    });
    $('#playback-month').addEventListener('change', (event) => {
      const month = Number(event.target.value);
      if (!month || month === state.playback.month) return;
      pausePlayback();
      state.playback.month = month;
      state.playback.lastSingleMonth = month;
      state.playback.index = 0;
      syncPlaybackPeriod();
      savePlaybackPrefs();
      loadPlayback();
    });
    $('#playback-play').addEventListener('click', togglePlayback);
    $('#playback-range').addEventListener('input', (event) => {
      pausePlayback();
      renderPlaybackFrame(Number(event.target.value));
    });
    $('.playback-timeline').addEventListener('mousemove', (event) => showPlaybackHover(event.clientX));
    $('.playback-timeline').addEventListener('mouseleave', hidePlaybackHover);
    $('#playback-bars').addEventListener('click', (event) => {
      const bar = event.target.closest('.playback-bar');
      if (bar && bar.dataset.category) togglePlaybackCategory(bar.dataset.category);
    });
    $('#playback-bars').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const bar = event.target.closest('.playback-bar');
      if (!bar || !bar.dataset.category) return;
      event.preventDefault();
      togglePlaybackCategory(bar.dataset.category);
    });
    $('#playback-category-chip').addEventListener('click', () => {
      if (!state.playback.category) return;
      pausePlayback();
      state.playback.category = '';
      savePlaybackPrefs();
      updatePlaybackText();
      renderPlaybackFrame(state.playback.index);
    });
    $('#playback-speed').addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-speed]');
      if (btn) setPlaybackSpeed(Number(btn.dataset.speed));
    });
    $('#playback-dedupe').addEventListener('change', (event) => {
      pausePlayback();
      state.playback.dedupe = event.target.checked;
      savePlaybackPrefs();
      loadPlayback();
    });

    document.addEventListener('keydown', (event) => {
      if ($('#playback-root').hidden) return;
      if (event.key === 'Escape') {
        closePlayback();
        return;
      }
      if (event.target && event.target.closest && event.target.closest('.playback-bar')) return;
      if (['INPUT', 'SELECT', 'BUTTON', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
      if (event.key === ' ') {
        event.preventDefault();
        togglePlayback();
      } else if (event.key === 'ArrowRight') {
        pausePlayback();
        renderPlaybackFrame(Math.min(state.playback.index + 1, state.playback.frames.length - 1));
      } else if (event.key === 'ArrowLeft') {
        pausePlayback();
        renderPlaybackFrame(Math.max(state.playback.index - 1, 0));
      }
    });

    $('#year-select').addEventListener('change', (event) => {
      state.year = event.target.value;
      state.tx.page = 1;
      clearExactFilter();
      updateHead();
      loadDashboard();
      if (state.view === 'ledger') loadTransactions();
    });

    $('#month-select').addEventListener('change', (event) => {
      state.month = Number(event.target.value);
      state.tx.page = 1;
      clearExactFilter();
      updateHead();
      loadDashboard();
      if (state.view === 'ledger') loadTransactions();
    });

    $('#person-select').addEventListener('change', (event) => {
      state.person = event.target.value;
      state.tx.page = 1;
      clearExactFilter();
      updateHead();
      loadDashboard();
      if (state.view === 'ledger') loadTransactions();
    });

    $('#transfer-toggle').addEventListener('change', (event) => {
      state.excludeTransfer = event.target.checked;
      state.tx.page = 1;
      clearExactFilter();
      updateHead();
      loadDashboard();
      if (state.view === 'ledger') loadTransactions();
    });

    $('#add-btn').addEventListener('click', () => openRecordModal(null));

    document.addEventListener('click', (event) => {
      const jump = event.target.closest('[data-jump]');
      if (jump) setView(jump.dataset.jump);
      const close = event.target.closest('[data-close]');
      if (close) closeModal();
      const unclassified = event.target.closest('[data-unclassified]');
      if (unclassified) {
        clearExactFilter();
        state.tx.q = '其他';
        state.tx.category = '';
        state.tx.direction = '支出';
        state.tx.page = 1;
        $('#tx-search').value = '其他';
        $('#tx-category').value = '';
        $$('#tx-direction button').forEach((b) => b.classList.toggle('active', b.dataset.value === '支出'));
        setView('ledger');
      }
      const duplicates = event.target.closest('[data-duplicates]');
      if (duplicates) openDuplicates();
      const dupLocate = event.target.closest('[data-dup-locate]');
      if (dupLocate) {
        state.tx.q = dupLocate.dataset.dupLocate || '';
        state.tx.category = '';
        state.tx.direction = dupLocate.dataset.dupDirection || '';
        state.tx.day = dupLocate.dataset.dupDate || '';
        state.tx.amount = dupLocate.dataset.dupAmount || '';
        state.tx.includeTransfer = true;
        state.tx.page = 1;
        $('#tx-search').value = state.tx.q;
        $('#tx-category').value = '';
        $$('#tx-direction button').forEach((b) => b.classList.toggle('active', b.dataset.value === state.tx.direction));
        closeModal();
        setView('ledger');
      }
      const clearExact = event.target.closest('[data-clear-exact]');
      if (clearExact) {
        clearExactFilter();
        state.tx.q = '';
        $('#tx-search').value = '';
        state.tx.page = 1;
        loadTransactions();
      }
    });

    $('#modal-root').addEventListener('click', (event) => {
      if (event.target.classList.contains('modal-backdrop')) closeModal();
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('#modal-root').hidden) closeModal();
    });

    $('#cat-detail-btn').addEventListener('click', () => {
      state.tx.category = '';
      state.tx.q = '';
      state.tx.page = 1;
      $('#tx-search').value = '';
      $('#tx-category').value = '';
      setView('ledger');
    });

    $('#category-legend').addEventListener('click', (event) => {
      const row = event.target.closest('.cat-row');
      if (!row) return;
      state.tx.category = row.dataset.cat;
      state.tx.q = '';
      state.tx.page = 1;
      $('#tx-search').value = '';
      $('#tx-category').value = row.dataset.cat;
      setView('ledger');
    });

    $('#recent-table').addEventListener('click', (event) => {
      const row = event.target.closest('[data-open-row]');
      if (!row) return;
      const rec = state.records.get(row.dataset.openRow);
      if (rec) openRecordModal(rec);
    });

    $('#tx-search').addEventListener('input', debounce((event) => {
      state.tx.q = event.target.value.trim();
      clearExactFilter();
      state.tx.page = 1;
      loadTransactions();
    }, 320));

    $('#tx-category').addEventListener('change', (event) => {
      state.tx.category = event.target.value;
      clearExactFilter();
      state.tx.page = 1;
      loadTransactions();
    });

    $('#tx-direction').addEventListener('click', (event) => {
      const btn = event.target.closest('button');
      if (!btn) return;
      state.tx.direction = btn.dataset.value;
      clearExactFilter();
      state.tx.page = 1;
      $$('#tx-direction button').forEach((b) => b.classList.toggle('active', b === btn));
      loadTransactions();
    });

    $('#tx-size').addEventListener('change', (event) => {
      state.tx.size = Number(event.target.value);
      state.tx.page = 1;
      loadTransactions();
    });

    $$('.ledger-table th.sortable').forEach((th) => {
      th.addEventListener('click', () => {
        const kind = th.dataset.sort;
        if (kind === 'date') {
          state.tx.sort = state.tx.sort === 'date_desc' ? 'date_asc' : 'date_desc';
        } else {
          state.tx.sort = state.tx.sort === 'amount_desc' ? 'amount_asc' : 'amount_desc';
        }
        state.tx.page = 1;
        loadTransactions();
      });
    });

    $('#tx-body').addEventListener('click', (event) => {
      const edit = event.target.closest('[data-edit]');
      if (edit) {
        const rec = state.records.get(edit.dataset.edit);
        if (rec) openRecordModal(rec);
        return;
      }
      const del = event.target.closest('[data-delete]');
      if (del) {
        const rec = state.records.get(del.dataset.delete);
        if (!rec) return;
        if (!window.confirm(`确定删除 ${rec.日期} 的这笔记录？`)) return;
        api('/api/transactions/delete', { method: 'POST', body: { row: rec._row, expected: recordExpected(rec) } })
          .then(() => { toast('已删除'); return refreshAfterWrite(); })
          .catch((err) => toast(err.message, 'error'));
        return;
      }
      const row = event.target.closest('[data-open-row]');
      if (row) {
        const rec = state.records.get(row.dataset.openRow);
        if (rec) openRecordModal(rec);
      }
    });

    $('#tx-pager').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-page]');
      if (!btn || btn.disabled) return;
      const page = Number(btn.dataset.page);
      if (!page || page === state.tx.page) return;
      state.tx.page = page;
      loadTransactions();
      $('.table-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    $('#scan-btn').addEventListener('click', () => loadScan(true));

    $('#file-list').addEventListener('change', (event) => {
      const select = event.target.closest('.file-person');
      if (!select) return;
      const card = select.closest('.file-card');
      card.dataset.person = select.value;
    });

    $('#file-list').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-preview]');
      if (!btn) return;
      openPreview(btn.closest('.file-card'));
    });

    window.addEventListener('resize', debounce(() => {
      Object.values(state.charts).forEach((chart) => chart && chart.resize());
    }, 160));
  }

  async function init() {
    bindEvents();
    try {
      await loadMeta();
      state.month = state.month || 0;
      const initialView = new URLSearchParams(window.location.search).get('view');
      if (initialView && ['dashboard', 'ledger', 'import'].includes(initialView)) {
        state.view = initialView;
        $$('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === initialView));
        $$('.view').forEach((section) => section.classList.toggle('hidden', section.id !== 'view-' + initialView));
      }
      $('#month-select').value = String(state.month);
      updateHead();
      await loadDashboard();
      if (state.view === 'ledger') await loadTransactions();
      if (state.view === 'import') await loadScan(true);
      if (new URLSearchParams(window.location.search).get('mode') === 'playback') {
        await openPlayback();
        if (new URLSearchParams(window.location.search).get('autoplay') === '1') {
          setTimeout(togglePlayback, 280);
        }
      }
    } catch (err) {
      toast('初始化失败：' + err.message, 'error');
      $('#page-sub').textContent = '无法连接本地服务，请确认 server.py 正在运行';
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();