/* 本地存储安全封装：统一命名空间与隐私模式容错 */

const STORAGE_PREFIX = 'fc_po_';

export function getItem(key, fallback = null) {
  try {
    const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch (_) {
    return fallback;
  }
}

export function setItem(key, value) {
  try {
    window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    return true;
  } catch (_) {
    return false;
  }
}

export function removeItem(key) {
  try {
    window.localStorage.removeItem(STORAGE_PREFIX + key);
  } catch (_) {
    // 忽略隐私模式或配额限制
  }
}
