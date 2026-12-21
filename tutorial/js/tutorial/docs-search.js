/* 教程章节多关键词 AND 过滤与双端搜索框同步 */

import { qs, qsa, toggleHidden } from '../common/dom.js';

export function filterDocs(rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];

  const sideInput = qs('#sideSearch');
  const mobInput = qs('#mobSearch');
  if (sideInput && sideInput.value.toLowerCase().trim() !== q) sideInput.value = q;
  if (mobInput && mobInput.value.toLowerCase().trim() !== q) mobInput.value = q;

  let shown = 0;
  qsa('.wrap .card').forEach((card) => {
    const text = card.textContent.toLowerCase();
    const hit = !terms.length || terms.every((t) => text.includes(t));
    toggleHidden(card, !hit);
    if (hit) shown += 1;

    if (card.id) {
      qsa(`a[href="#${card.id}"]`).forEach((link) => {
        toggleHidden(link, !hit);
      });
    }
  });

  const noResult = qs('#noResult');
  if (noResult) {
    noResult.classList.toggle('is-visible', Boolean(terms.length && shown === 0));
  }
}

export function clearSearch() {
  const sideInput = qs('#sideSearch');
  const mobInput = qs('#mobSearch');
  if (sideInput) sideInput.value = '';
  if (mobInput) mobInput.value = '';
  filterDocs('');
}

export function initDocsSearch() {
  const sideInput = qs('#sideSearch');
  const mobInput = qs('#mobSearch');
  const clearBtn = qs('#clearSearchBtn');

  if (sideInput) {
    sideInput.addEventListener('input', (e) => filterDocs(e.target.value));
  }
  if (mobInput) {
    mobInput.addEventListener('input', (e) => filterDocs(e.target.value));
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', clearSearch);
  }
}
