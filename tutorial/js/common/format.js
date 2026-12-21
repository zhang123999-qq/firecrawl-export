/* 公共配置常量、格式化、URL 校验与剪贴板降级工具 */

export const DEFAULT_ENDPOINT = 'https://firecrawl.006336.xyz';

export function resolveActiveEndpoint(loc = window.location) {
  if (loc && typeof loc.protocol === 'string' && loc.protocol.startsWith('http') && loc.hostname && loc.hostname !== 'firecrawl.006336.xyz') {
    return loc.origin;
  }
  return DEFAULT_ENDPOINT;
}

export function getCstTodayStr(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function formatCstDate(value) {
  if (!value) return '—';
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const ts = Date.parse(s);
  if (Number.isNaN(ts)) return s;
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

export function formatCurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '¥0.00';
  return '¥' + num.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '0';
  return num.toLocaleString('zh-CN');
}

export function truncateText(str, maxLen = 36) {
  const s = String(str || '');
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function isValidHttpUrl(url) {
  return /^https?:\/\//i.test(String(url || '').trim());
}

export async function writeClipboard(text) {
  const content = String(text ?? '');
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(content);
    return;
  }
  const ta = document.createElement('textarea');
  ta.value = content;
  ta.className = 'u-clipboard-trap';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(ta);
  if (!ok) {
    throw new Error('copy failed');
  }
}
