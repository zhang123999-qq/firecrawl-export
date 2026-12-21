/* 统计数字与近 7 天趋势图模块（每 5 分钟刷新） */

import { createEl, qs, toggleHidden } from '../common/dom.js';
import { getCstTodayStr } from '../common/format.js';
import { requestJSON } from '../common/request.js';

export function renderHistory(historyData) {
  const bars = qs('#trendBars');
  const labels = qs('#trendLabels');
  const empty = qs('#trendEmpty');
  if (!bars || !labels) return;

  const oldVals = qs('#trendValues');
  if (oldVals) oldVals.remove();
  bars.textContent = '';
  labels.textContent = '';

  if (!historyData || Array.isArray(historyData) || typeof historyData !== 'object') {
    toggleHidden(empty, false);
    return;
  }

  const rawDays = Object.keys(historyData)
    .filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k))
    .sort();
  if (!rawDays.length) {
    toggleHidden(empty, false);
    return;
  }
  toggleHidden(empty, true);

  const todayStr = getCstTodayStr();
  const endStr = rawDays[rawDays.length - 1] > todayStr ? rawDays[rawDays.length - 1] : todayStr;
  const endMs = Date.parse(`${endStr}T00:00:00Z`);
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    days.push(new Date(endMs - i * 86400000).toISOString().slice(0, 10));
  }

  const counts = days.map((d) => Math.max(0, Number(historyData[d]) || 0));
  const max = Math.max(...counts, 1);

  const valsRow = createEl('div', { id: 'trendValues', className: 'trend-values' });
  bars.parentElement.insertBefore(valsRow, bars);

  days.forEach((d, idx) => {
    const v = counts[idx];
    const barHeight = v > 0 ? Math.max(4, Math.round((v / max) * 64)) : 2;
    const bar = createEl('div', {
      className: v > 0 ? 'trend-bar' : 'trend-bar is-zero',
      title: `${d}：${v} 次`,
    });
    bar.style.setProperty('--bar-h', `${barHeight}px`);
    bars.appendChild(bar);

    valsRow.appendChild(createEl('div', { className: 'trend-cell', text: String(v) }));
    labels.appendChild(createEl('div', { className: 'trend-cell', text: d.slice(5) }));
  });
}

export async function refreshStats() {
  const todayEl = qs('#statToday');
  const totalEl = qs('#statTotal');
  const updatedEl = qs('#statUpdated');

  try {
    const { data } = await requestJSON('/stats', { timeoutMs: 8000 });
    if (todayEl) todayEl.textContent = data && data.today !== undefined ? String(data.today) : '–';
    if (totalEl) totalEl.textContent = data && data.total !== undefined ? String(data.total) : '–';
    if (updatedEl) {
      updatedEl.textContent =
        data && data.updated_at && data.updated_at !== '-'
          ? `更新于 ${data.updated_at}`
          : '等待统计任务生成';
    }
  } catch (_) {
    // 保留现有占位或上次数值
  }

  try {
    const { data: historyData } = await requestJSON('/history.json', { timeoutMs: 8000 });
    renderHistory(historyData);
  } catch (_) {
    // 忽略统计加载失败
  }
}

export function initStatsChart() {
  refreshStats();
  return window.setInterval(refreshStats, 300000);
}
