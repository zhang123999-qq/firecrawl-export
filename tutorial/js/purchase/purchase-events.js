/* 采购交互事件中心：统一使用事件委托绑定检索防抖、排序、分页、全选、批量确认与键盘闭环 */

import { delegate, qs } from '../common/dom.js';

export function bindPurchaseEvents(root, handlers) {
  if (!root) return () => {};

  const cleanups = [];
  let searchTimer = null;

  const authForm = qs('#poAuthForm', root);
  if (authForm) {
    const onAuthSubmit = (e) => {
      e.preventDefault();
      const input = qs('#poTokenInput', root);
      const remember = qs('#poTokenRemember', root);
      handlers.onAuthSubmit(input ? input.value : '', Boolean(remember && remember.checked));
    };
    authForm.addEventListener('submit', onAuthSubmit);
    cleanups.push(() => authForm.removeEventListener('submit', onAuthSubmit));
  }
  cleanups.push(
    delegate(root, 'click', '#poClearTokenBtn', () => handlers.onClearToken())
  );

  cleanups.push(
    delegate(root, 'click', '[data-kpi-filter]', (_e, btn) => {
      handlers.onKpiClick(btn.dataset.kpiFilter);
    })
  );

  cleanups.push(
    delegate(root, 'click', '[data-po-quick-view]', (e, link) => {
      e.preventDefault();
      handlers.onQuickView(link.dataset.poQuickView);
    })
  );

  const searchEl = qs('#poSearch', root);
  if (searchEl) {
    const onSearchInput = (e) => {
      const val = e.target.value;
      if (searchTimer) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        handlers.onFilterChange({ keyword: val });
      }, 300);
    };
    searchEl.addEventListener('input', onSearchInput);
    cleanups.push(() => searchEl.removeEventListener('input', onSearchInput));
  }

  const bindChange = (sel, mapper) => {
    const el = qs(sel, root);
    if (!el) return;
    const fn = (e) => mapper(e.target.value);
    el.addEventListener('change', fn);
    cleanups.push(() => el.removeEventListener('change', fn));
  };

  bindChange('#poStatusFilter', (val) => handlers.onFilterChange({ status: val, overdueOnly: false }));
  bindChange('#poSupplierFilter', (val) => handlers.onFilterChange({ supplier: val }));
  bindChange('#poDateFrom', (val) => handlers.onFilterChange({ dateFrom: val }));
  bindChange('#poDateTo', (val) => handlers.onFilterChange({ dateTo: val }));
  bindChange('#poSortSelect', (val) => {
    const [field, order] = String(val).split(':');
    handlers.onSortChange(field, order);
  });
  bindChange('#poPageSize', (val) => handlers.onPageSizeChange(Number(val) || 10));

  cleanups.push(
    delegate(root, 'click', '#poFilterToggle', () => handlers.onToggleFilters())
  );
  cleanups.push(
    delegate(root, 'click', '#poResetFilters, #poEmptyResetBtn', () => handlers.onResetFilters())
  );
  cleanups.push(
    delegate(root, 'click', '#poRefreshBtn, #poRetryBtn', () => handlers.onRefresh())
  );
  cleanups.push(
    delegate(root, 'click', '#poExportBtn', () => handlers.onExportAll())
  );
  cleanups.push(
    delegate(root, 'click', '#poNewBtn, #poEmptyNewBtn', (_e, btn) => handlers.onOpenCreate(btn))
  );

  cleanups.push(
    delegate(root, 'click', '.po-sort-btn', (_e, btn) => handlers.onColumnSort(btn.dataset.sortField))
  );

  const selectAllEl = qs('#poSelectAll', root);
  if (selectAllEl) {
    const fn = (e) => handlers.onSelectAll(e.target.checked);
    selectAllEl.addEventListener('change', fn);
    cleanups.push(() => selectAllEl.removeEventListener('change', fn));
  }

  cleanups.push(
    delegate(root, 'change', '[data-select-id]', (_e, cb) => handlers.onSelectRow(cb.dataset.selectId))
  );

  cleanups.push(
    delegate(root, 'click', '[data-view-id]', (_e, btn) => handlers.onOpenView(btn.dataset.viewId, btn))
  );

  cleanups.push(
    delegate(root, 'click', '[data-edit-id]', (_e, btn) => handlers.onOpenEdit(btn.dataset.editId, btn))
  );

  cleanups.push(
    delegate(root, 'click', '#poPrevPage', () => handlers.onPageDelta(-1))
  );
  cleanups.push(
    delegate(root, 'click', '#poNextPage', () => handlers.onPageDelta(1))
  );

  cleanups.push(
    delegate(root, 'click', '#poBulkSubmitBtn', () => handlers.onBulkSubmit())
  );
  cleanups.push(
    delegate(root, 'click', '#poBulkExportBtn', () => handlers.onBulkExport())
  );
  cleanups.push(
    delegate(root, 'click', '#poBulkClearBtn', () => handlers.onBulkClear())
  );

  cleanups.push(
    delegate(root, 'click', '#poDrawerClose, #poDrawerCancelBtn, #poFormCancelBtn', () => handlers.onRequestCloseDrawer())
  );

  const backdrop = qs('#poDrawerBackdrop', root);
  if (backdrop) {
    const onBackdropClick = (e) => {
      if (e.target === backdrop) handlers.onRequestCloseDrawer();
    };
    backdrop.addEventListener('click', onBackdropClick);
    cleanups.push(() => backdrop.removeEventListener('click', onBackdropClick));
  }

  cleanups.push(
    delegate(root, 'input', '#poEditForm input, #poEditForm textarea', (e) => handlers.onFormInput(e.target))
  );
  cleanups.push(
    delegate(root, 'click', '#poAddLineBtn', () => handlers.onAddLineItem())
  );
  cleanups.push(
    delegate(root, 'click', '[data-remove-line]', (_e, btn) => handlers.onRemoveLineItem(Number(btn.dataset.removeLine)))
  );
  cleanups.push(
    delegate(root, 'click', '[data-submit-mode]', (_e, btn) => {
      handlers.onFormSubmit(btn.dataset.submitMode === 'submit');
    })
  );

  cleanups.push(
    delegate(document, 'click', '#poConfirmCancel', () => handlers.onConfirmCancel())
  );
  cleanups.push(
    delegate(document, 'click', '#poConfirmOk', () => handlers.onConfirmOk())
  );

  const onKeyDown = (e) => {
    const tag = document.activeElement ? document.activeElement.tagName : '';
    const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (e.key === 'Escape') {
      handlers.onEscape();
      return;
    }
    if (!isTyping && e.key === '/') {
      e.preventDefault();
      if (searchEl) searchEl.focus();
    } else if (!isTyping && (e.key === 'n' || e.key === 'N')) {
      e.preventDefault();
      handlers.onOpenCreate(qs('#poNewBtn', root));
    }
  };
  document.addEventListener('keydown', onKeyDown);
  cleanups.push(() => document.removeEventListener('keydown', onKeyDown));

  return () => {
    if (searchTimer) window.clearTimeout(searchTimer);
    cleanups.forEach((fn) => fn());
  };
}
