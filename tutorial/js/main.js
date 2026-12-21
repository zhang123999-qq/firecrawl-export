/* 全局引导入口：公共状态灯、域名同步、回到顶部与按页面路由初始化 */

import { qs, qsa } from './common/dom.js';
import { DEFAULT_ENDPOINT, resolveActiveEndpoint } from './common/format.js';
import { requestJSON } from './common/request.js';
import { initTutorialPage } from './tutorial/tutorial-page.js';
import { initPurchasePage } from './purchase/purchase-page.js';

function syncDomainEndpoint(activeEndpoint) {
  if (activeEndpoint === DEFAULT_ENDPOINT) return;
  const epEl = qs('#endpoint');
  if (epEl) {
    epEl.textContent = `${activeEndpoint} ⧉`;
  }
  qsa('.codebox code').forEach((el) => {
    if (el.textContent.includes(DEFAULT_ENDPOINT)) {
      el.textContent = el.textContent.split(DEFAULT_ENDPOINT).join(activeEndpoint);
    }
  });
}

async function initHealthPing() {
  const dot = qs('#dot');
  const txt = qs('#statusText');
  const foot = qs('#footStatus');
  if (!dot && !txt && !foot) return;

  try {
    const { data } = await requestJSON('/ping', { timeoutMs: 8000 });
    if (data && data.status === 'ok') {
      if (dot) dot.classList.add('ok');
      if (txt) txt.textContent = '服务运行中';
      if (foot) {
        foot.textContent = '● 服务运行中';
        foot.classList.add('is-ok');
      }
      return;
    }
    throw new Error('bad status');
  } catch (_) {
    if (dot) dot.classList.add('bad');
    if (txt) txt.textContent = '服务异常，请稍后重试';
    if (foot) {
      foot.textContent = '● 服务异常';
      foot.classList.add('is-bad');
    }
  }
}

function initBackToTop() {
  const btn = qs('#toTop');
  if (!btn) return;
  const onScroll = () => {
    btn.classList.toggle('show', window.scrollY > 400);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  btn.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  onScroll();
}

function bootstrap() {
  const activeEndpoint = resolveActiveEndpoint();
  syncDomainEndpoint(activeEndpoint);
  initHealthPing();
  initBackToTop();

  const page = document.body.dataset.page || 'tutorial';
  if (page === 'tutorial') {
    initTutorialPage({ activeEndpoint });
  } else if (page === 'purchase') {
    initPurchasePage();
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
} else {
  bootstrap();
}
