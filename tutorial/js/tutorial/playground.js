/* 在线试用模块：/v2/scrape 校验、90s 超时、非 JSON 容错与耗时展示 */

import { qs, toggleHidden } from '../common/dom.js';
import { isValidHttpUrl } from '../common/format.js';
import { requestJSON } from '../common/request.js';

const TUTORIAL_PUBLIC_DEMO_KEY = 'fc-demo-fe23ec3c07c83757';

export async function runPlaygroundScrape() {
  const input = qs('#pgUrl');
  const btn = qs('#pgBtn');
  const status = qs('#pgStatus');
  const result = qs('#pgResult');
  const mdEl = qs('#pgMd');
  const metaEl = qs('#pgMeta');
  if (!input || !btn || !status || !result) return;

  const url = input.value.trim();
  if (!isValidHttpUrl(url)) {
    status.textContent = '请输入以 http:// 或 https:// 开头的完整网址';
    input.focus();
    return;
  }

  btn.disabled = true;
  btn.textContent = '抓取中…';
  status.textContent = '正在抓取，请稍候（体验 key：20 单位/小时/IP、全站 600 单位/5 小时）…';
  toggleHidden(result, true);

  const t0 = performance.now();
  try {
    const { data } = await requestJSON('/v2/scrape', {
      method: 'POST',
      timeoutMs: 90000,
      headers: {
        Authorization: `Bearer ${TUTORIAL_PUBLIC_DEMO_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        url,
        formats: ['markdown'],
        onlyMainContent: true,
      }),
    });

    if (!data || !data.success) {
      throw new Error((data && (data.error || data.message)) || '抓取失败');
    }

    const md = (data.data && data.data.markdown) || '(未返回 markdown)';
    const meta = (data.data && data.data.metadata) || {};
    if (mdEl) mdEl.textContent = md.slice(0, 4000);
    if (metaEl) {
      metaEl.textContent =
        `标题：${meta.title || '—'} · 状态码：${meta.statusCode || '—'}` +
        (md.length > 4000 ? ' · 仅显示前 4000 字符，点复制拿全文' : '');
    }
    toggleHidden(result, false);
    status.textContent = `抓取成功 ✓（耗时 ${((performance.now() - t0) / 1000).toFixed(1)}s）`;
  } catch (err) {
    const msg = (err && err.message) || '未知错误';
    status.textContent = `抓取失败：${msg}。体验 key 配额：单 IP 20 单位/小时、全站 600 单位/5 小时（crawl 仅正式 key 可用且 crawl ≤ 50 页消耗 5 单位），请稍后再试。`;
  } finally {
    btn.disabled = false;
    btn.textContent = '开始抓取';
  }
}

export function initPlayground() {
  const input = qs('#pgUrl');
  const btn = qs('#pgBtn');
  if (btn) {
    btn.addEventListener('click', runPlaygroundScrape);
  }
  if (input) {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        runPlaygroundScrape();
      }
    });
  }
}
