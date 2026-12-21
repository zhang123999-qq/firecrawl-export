/* 教程页总控：事件委托（代码复制、Scoped Tabs）、侧栏滚动高亮与子模块装配 */

import { delegate, qs, qsa } from '../common/dom.js';
import { writeClipboard } from '../common/format.js';
import { initDocsSearch } from './docs-search.js';
import { initPlayground } from './playground.js';
import { initStatsChart } from './stats-chart.js';

function initCopyHandlers(activeEndpoint) {
  delegate(document, 'click', '.copybtn', async (_event, btn) => {
    const codeEl = btn.parentElement ? qs('code', btn.parentElement) : null;
    if (!codeEl) return;
    try {
      await writeClipboard(codeEl.innerText);
      btn.textContent = '已复制 ✓';
    } catch (_) {
      btn.textContent = '复制失败';
    }
    window.setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  });

  const epEl = qs('#endpoint');
  if (epEl) {
    epEl.addEventListener('click', async () => {
      try {
        await writeClipboard(activeEndpoint);
        epEl.textContent = '已复制 ✓';
        window.setTimeout(() => {
          epEl.textContent = `${activeEndpoint} ⧉`;
        }, 1500);
      } catch (_) {
        // 忽略剪贴板权限错误
      }
    });
  }
}

function initTabs() {
  delegate(document, 'click', '.tab[data-tab-target]', (_event, tabBtn) => {
    const scope = tabBtn.closest('.card') || document;
    const targetId = tabBtn.dataset.tabTarget;
    qsa('.tab', scope).forEach((t) => {
      const active = t === tabBtn;
      t.classList.toggle('active', active);
      t.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    qsa('.tabpane', scope).forEach((pane) => {
      pane.classList.toggle('active', pane.id === targetId);
    });
  });
}

function initScrollSpy() {
  const links = qsa('#sidebar a[href^="#"]');
  if (!links.length) return;
  const map = new Map(links.map((a) => [a.getAttribute('href').slice(1), a]));
  let ticking = false;

  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      let current = null;
      map.forEach((_a, id) => {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 90) {
          current = id;
        }
      });
      links.forEach((a) => {
        a.classList.toggle('active', a.getAttribute('href') === `#${current}`);
      });
    });
  };

  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

export function initTutorialPage({ activeEndpoint }) {
  initCopyHandlers(activeEndpoint);
  initTabs();
  initScrollSpy();
  initStatsChart();
  initDocsSearch();
  initPlayground();
}
