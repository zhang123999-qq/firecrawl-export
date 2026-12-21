/* 采购工作台纯渲染层：仅根据只读 State 更新 DOM，不包含请求或状态变更 */

import { announce, createEl, qs, qsa, toggleHidden } from '../common/dom.js';
import { formatCurrency, formatNumber, truncateText } from '../common/format.js';
import { renderFormIntoDrawer } from './purchase-form.js';
import { hasAuthToken, isDemoMode } from './purchase-api.js';
import { hasActiveFilters } from './purchase-state.js';

const STATUS_META = {
  draft: { label: '草稿', badge: 'badge--muted' },
  pending: { label: '审批中', badge: 'badge--amber' },
  approved: { label: '已批准', badge: 'badge--blue' },
  completed: { label: '已完成', badge: 'badge--green' },
  rejected: { label: '已驳回', badge: 'badge--red' },
};

function getStatusBadge(status, isOverdue = false) {
  const meta = STATUS_META[status] || { label: status, badge: 'badge--muted' };
  const wrap = createEl('span', { className: 'u-flex u-items-center u-gap-2 u-flex-wrap' }, [
    createEl('span', { className: `badge ${meta.badge}`, text: meta.label }),
  ]);
  if (isOverdue) {
    wrap.appendChild(createEl('span', { className: 'badge badge--red', text: '超期' }));
  }
  return wrap;
}

export function showToast(message, variant = 'info') {
  const stack = qs('#poToastStack');
  if (!stack) return;
  const cls = variant === 'ok' ? 'toast toast--ok' : variant === 'error' ? 'toast toast--error' : variant === 'warn' ? 'toast toast--warn' : 'toast';
  const toast = createEl('div', { className: cls, role: 'status', text: message });
  stack.appendChild(toast);
  announce(message);
  window.setTimeout(() => {
    toast.remove();
  }, 3600);
}

function renderKpis(state) {
  const { kpis, filters } = state;
  const setVal = (id, v) => {
    const el = qs(id);
    if (el) el.textContent = v;
  };
  setVal('#poKpiDraft', formatNumber(kpis.draftCount));
  setVal('#poKpiPending', formatNumber(kpis.pendingCount));
  setVal('#poKpiMonthTotal', formatCurrency(kpis.monthTotal));
  setVal('#poKpiOverdue', formatNumber(kpis.overdueCount));

  qsa('[data-kpi-filter]').forEach((btn) => {
    const key = btn.dataset.kpiFilter;
    const active =
      (key === 'draft' && filters.status === 'draft') ||
      (key === 'pending' && filters.status === 'pending') ||
      (key === 'overdue' && filters.overdueOnly);
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  qsa('[data-po-quick-view]').forEach((link) => {
    const qv = link.dataset.poQuickView;
    const active =
      (qv === 'all' && !filters.status && !filters.overdueOnly) ||
      (qv === 'pending' && filters.status === 'pending') ||
      (qv === 'draft' && filters.status === 'draft') ||
      (qv === 'overdue' && filters.overdueOnly);
    link.classList.toggle('active', active);
  });
}

function renderFilters(state) {
  const { filters, sort, suppliers, filtersCollapsed } = state;
  const searchEl = qs('#poSearch');
  const statusEl = qs('#poStatusFilter');
  const supplierEl = qs('#poSupplierFilter');
  const fromEl = qs('#poDateFrom');
  const toEl = qs('#poDateTo');
  const sortEl = qs('#poSortSelect');
  const gridEl = qs('#poFilterGrid');
  const toggleBtn = qs('#poFilterToggle');

  if (searchEl && searchEl.value !== filters.keyword) searchEl.value = filters.keyword;
  if (statusEl && statusEl.value !== filters.status) statusEl.value = filters.status;
  if (fromEl && fromEl.value !== filters.dateFrom) fromEl.value = filters.dateFrom;
  if (toEl && toEl.value !== filters.dateTo) toEl.value = filters.dateTo;

  const sortVal = `${sort.field}:${sort.order}`;
  if (sortEl && sortEl.value !== sortVal) sortEl.value = sortVal;

  if (supplierEl) {
    const currentOpts = qsa('option', supplierEl).map((o) => o.value).slice(1);
    const same = currentOpts.length === suppliers.length && currentOpts.every((v, i) => v === suppliers[i]);
    if (!same) {
      supplierEl.textContent = '';
      supplierEl.appendChild(createEl('option', { value: '', text: '全部供应商' }));
      suppliers.forEach((s) => supplierEl.appendChild(createEl('option', { value: s, text: s })));
    }
    supplierEl.value = filters.supplier || '';
  }

  if (gridEl) gridEl.classList.toggle('is-collapsed', Boolean(filtersCollapsed));
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', filtersCollapsed ? 'false' : 'true');
    toggleBtn.textContent = filtersCollapsed ? '展开筛选' : '收起筛选';
  }
}

function renderTableAndCards(state) {
  const { items, selectedIds, activeId, sort } = state;
  const tbody = qs('#poTableBody');
  const mobileList = qs('#poMobileList');
  const selectAll = qs('#poSelectAll');
  if (!tbody || !mobileList) return;

  tbody.textContent = '';
  mobileList.textContent = '';

  qsa('th[data-sort-col]').forEach((th) => {
    const col = th.dataset.sortCol;
    const btn = qs('.po-sort-btn', th);
    const baseText =
      col === 'code' ? '采购单号' : col === 'totalAmount' ? '总金额' : col === 'expectedDate' ? '预期交期' : '更新时间';
    if (sort.field === col) {
      th.setAttribute('aria-sort', sort.order === 'asc' ? 'ascending' : 'descending');
      if (btn) btn.textContent = `${baseText} ${sort.order === 'asc' ? '↑' : '↓'}`;
    } else {
      th.setAttribute('aria-sort', 'none');
      if (btn) btn.textContent = baseText;
    }
  });

  if (selectAll) {
    const allChecked = items.length > 0 && items.every((i) => selectedIds.has(i.id));
    const someChecked = items.some((i) => selectedIds.has(i.id));
    selectAll.checked = allChecked;
    selectAll.indeterminate = !allChecked && someChecked;
  }

  items.forEach((order) => {
    const checked = selectedIds.has(order.id);
    const isSelectedRow = activeId === order.id;
    const rowCls = [checked ? 'is-selected' : '', isSelectedRow ? 'is-active' : ''].filter(Boolean).join(' ');

    const tr = createEl('tr', { className: rowCls, dataset: { orderId: order.id } }, [
      createEl('td', {}, [
        createEl('input', {
          type: 'checkbox',
          checked,
          'data-select-id': order.id,
          'aria-label': `选择采购单 ${order.code}`,
        }),
      ]),
      createEl('td', { className: 'u-mono', text: order.code }),
      createEl('td', { text: order.supplier }),
      createEl('td', {}, [
        createEl('span', { className: 'u-truncate', title: order.materialSummary, text: truncateText(order.materialSummary, 28) }),
        createEl('span', { className: 'badge badge--muted u-gap-2', text: `${order.itemCount} 项` }),
      ]),
      createEl('td', { className: 'u-text-right u-mono', text: formatCurrency(order.totalAmount) }),
      createEl('td', {}, [getStatusBadge(order.status, order.isOverdue)]),
      createEl('td', { className: 'u-mono', text: order.expectedDate }),
      createEl('td', { className: 'u-mono muted', text: order.updatedAt }),
      createEl('td', {}, [
        createEl('div', { className: 'u-flex u-gap-2' }, [
          createEl('button', {
            type: 'button',
            className: 'btn btn--sm',
            text: '查看',
            dataset: { viewId: order.id },
          }),
          createEl('button', {
            type: 'button',
            className: 'btn btn--ghost btn--sm',
            text: '编辑',
            disabled: isDemoMode(),
            dataset: { editId: order.id },
          }),
        ]),
      ]),
    ]);
    tbody.appendChild(tr);

    const card = createEl('article', { className: `po-mobile-card${checked ? ' is-selected' : ''}`, dataset: { orderId: order.id } }, [
      createEl('div', { className: 'po-mobile-card__top' }, [
        createEl('label', { className: 'u-flex u-items-center u-gap-2' }, [
          createEl('input', {
            type: 'checkbox',
            checked,
            'data-select-id': order.id,
            'aria-label': `选择采购单 ${order.code}`,
          }),
          createEl('strong', { className: 'u-mono', text: order.code }),
        ]),
        getStatusBadge(order.status, order.isOverdue),
      ]),
      createEl('div', { className: 'po-mobile-card__mid' }, [
        createEl('div', { text: `供应商：${order.supplier}` }),
        createEl('div', { text: `物料：${order.materialSummary}` }),
        createEl('div', { text: `交期：${order.expectedDate}` }),
      ]),
      createEl('div', { className: 'po-mobile-card__bot' }, [
        createEl('strong', { className: 'u-mono', text: formatCurrency(order.totalAmount) }),
        createEl('div', { className: 'u-flex u-gap-2' }, [
          createEl('button', { type: 'button', className: 'btn btn--sm', text: '查看', dataset: { viewId: order.id } }),
          createEl('button', { type: 'button', className: 'btn btn--ghost btn--sm', text: '编辑', disabled: isDemoMode(), dataset: { editId: order.id } }),
        ]),
      ]),
    ]);
    mobileList.appendChild(card);
  });
}

function renderPagination(state) {
  const { total, page, pageSize, status, items } = state;
  const pagEl = qs('#poPagination');
  const sumEl = qs('#poPageSummary');
  const indEl = qs('#poPageIndicator');
  const prevBtn = qs('#poPrevPage');
  const nextBtn = qs('#poNextPage');
  const sizeEl = qs('#poPageSize');
  if (!pagEl) return;

  if (status === 'error' || (items.length === 0 && total === 0)) {
    toggleHidden(pagEl, true);
    return;
  }

  toggleHidden(pagEl, false);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);

  if (sumEl) sumEl.textContent = `第 ${from}–${to} 条 / 共 ${total} 条`;
  if (indEl) indEl.textContent = `${page} / ${totalPages} 页`;
  if (sizeEl && Number(sizeEl.value) !== pageSize) sizeEl.value = String(pageSize);
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalPages;
}

function renderListState(state) {
  const { status, items, allCount, filters, errorMessage, selectedIds } = state;
  const region = qs('#poListSection');
  const skel = qs('#poSkeleton');
  const errBox = qs('#poErrorBox');
  const errMsg = qs('#poErrorMsg');
  const emptyAll = qs('#poEmptyAll');
  const emptyFilter = qs('#poEmptyFilter');
  const tableWrap = qs('#poTableWrap');
  const mobileList = qs('#poMobileList');
  const bulkBar = qs('#poBulkBar');
  const selCount = qs('#poSelectedCount');

  if (region) region.classList.toggle('is-refreshing', status === 'refreshing');
  if (selCount) selCount.textContent = String(selectedIds.size);
  toggleHidden(bulkBar, selectedIds.size === 0);

  const showSkeleton = status === 'loading' && items.length === 0;
  const showError = status === 'error';
  const showEmptyAll = !showSkeleton && !showError && items.length === 0 && allCount === 0 && !hasActiveFilters(filters);
  const showEmptyFilter = !showSkeleton && !showError && items.length === 0 && !showEmptyAll;
  const showData = !showSkeleton && !showError && items.length > 0;

  toggleHidden(skel, !showSkeleton);
  toggleHidden(errBox, !showError);
  if (errMsg && showError) errMsg.textContent = errorMessage || '请稍后重试';
  toggleHidden(emptyAll, !showEmptyAll);
  toggleHidden(emptyFilter, !showEmptyFilter);
  toggleHidden(tableWrap, !showData);
  toggleHidden(mobileList, !showData);

  if (showData) {
    renderTableAndCards(state);
  }
  renderPagination(state);
}

function renderViewDrawer(order, bodyEl, footEl) {
  bodyEl.textContent = '';
  footEl.textContent = '';

  const kvGrid = createEl('div', { className: 'po-detail-grid' }, [
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '采购单号' }),
      createEl('div', { className: 'po-detail-kv__v u-mono', text: order.code }),
    ]),
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '当前状态' }),
      createEl('div', { className: 'po-detail-kv__v' }, [getStatusBadge(order.status, order.isOverdue)]),
    ]),
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '供应商' }),
      createEl('div', { className: 'po-detail-kv__v', text: order.supplier }),
    ]),
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '预期交期' }),
      createEl('div', { className: 'po-detail-kv__v u-mono', text: order.expectedDate }),
    ]),
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '更新时间' }),
      createEl('div', { className: 'po-detail-kv__v u-mono', text: order.updatedAt }),
    ]),
    createEl('div', { className: 'po-detail-kv' }, [
      createEl('div', { className: 'po-detail-kv__k', text: '备注说明' }),
      createEl('div', { className: 'po-detail-kv__v', text: order.remark || '—' }),
    ]),
  ]);

  const itemRows = (order.items || []).map((line) => {
    const lineSub = (Number(line.qty) || 0) * (Number(line.unitPrice) || 0);
    return createEl('tr', {}, [
      createEl('td', { text: line.materialName }),
      createEl('td', { className: 'u-text-right u-mono', text: String(line.qty) }),
      createEl('td', { className: 'u-text-right u-mono', text: formatCurrency(line.unitPrice) }),
      createEl('td', { className: 'u-text-right u-mono', text: `${line.taxRate ?? 0}%` }),
      createEl('td', { className: 'u-text-right u-mono', text: formatCurrency(lineSub) }),
    ]);
  });

  const itemsTable = createEl('div', { className: 'tablewrap' }, [
    createEl('table', { className: 'data-table', 'aria-label': '采购明细' }, [
      createEl('thead', {}, [
        createEl('tr', {}, [
          createEl('th', { scope: 'col', text: '物料名称' }),
          createEl('th', { scope: 'col', className: 'u-text-right', text: '数量' }),
          createEl('th', { scope: 'col', className: 'u-text-right', text: '单价' }),
          createEl('th', { scope: 'col', className: 'u-text-right', text: '税率' }),
          createEl('th', { scope: 'col', className: 'u-text-right', text: '小计' }),
        ]),
      ]),
      createEl('tbody', {}, itemRows),
    ]),
  ]);

  const summary = createEl('div', { className: 'po-summary-box' }, [
    createEl('div', { className: 'po-summary-row' }, [
      createEl('span', { className: 'muted', text: '不含税小计' }),
      createEl('span', { className: 'u-mono', text: formatCurrency(order.subtotal) }),
    ]),
    createEl('div', { className: 'po-summary-row' }, [
      createEl('span', { className: 'muted', text: '税额' }),
      createEl('span', { className: 'u-mono', text: formatCurrency(order.taxAmount) }),
    ]),
    createEl('div', { className: 'po-summary-row po-summary-row--total' }, [
      createEl('span', { text: '价税合计' }),
      createEl('span', { className: 'u-mono', text: formatCurrency(order.totalAmount) }),
    ]),
  ]);

  const timeline = createEl(
    'ul',
    { className: 'po-timeline' },
    (order.timeline || []).map((t) =>
      createEl('li', {}, [
        createEl('div', { className: 'u-mono', text: t.at }),
        createEl('div', { text: t.text }),
      ])
    )
  );

  bodyEl.appendChild(kvGrid);
  bodyEl.appendChild(itemsTable);
  bodyEl.appendChild(summary);
  bodyEl.appendChild(timeline);

  footEl.appendChild(
    createEl('button', { type: 'button', id: 'poDrawerCancelBtn', className: 'btn btn--ghost', text: '关闭' })
  );
  footEl.appendChild(
    createEl('button', {
      type: 'button',
      id: 'poDrawerSwitchEditBtn',
      className: 'btn btn--primary',
      text: '编辑采购单',
      disabled: isDemoMode(),
      dataset: { editId: order.id },
    })
  );
}

function renderDrawer(state) {
  const workspace = qs('#poWorkspace');
  const backdrop = qs('#poDrawerBackdrop');
  const drawer = qs('#poDrawer');
  const titleEl = qs('#poDrawerTitle');
  const bodyEl = qs('#poDrawerBody');
  const footEl = qs('#poDrawerFoot');
  if (!workspace || !backdrop || !drawer || !titleEl || !bodyEl || !footEl) return;

  const isOpen = state.drawerMode !== 'closed';
  workspace.classList.toggle('has-panel', isOpen);
  toggleHidden(backdrop, !isOpen);

  if (!isOpen) return;

  const isSideDocked = window.innerWidth >= 1400;
  drawer.setAttribute('aria-modal', isSideDocked ? 'false' : 'true');

  if (state.drawerMode === 'view' && state.detailItem) {
    titleEl.textContent = `采购单详情 · ${state.detailItem.code}`;
    renderViewDrawer(state.detailItem, bodyEl, footEl);
  } else if (state.drawerMode === 'create') {
    titleEl.textContent = '新建采购单';
    renderFormIntoDrawer(bodyEl, footEl, state.suppliers);
  } else if (state.drawerMode === 'edit' && state.detailItem) {
    titleEl.textContent = `编辑采购单 · ${state.detailItem.code}`;
    renderFormIntoDrawer(bodyEl, footEl, state.suppliers);
  }
}

function renderConfirmModal(state) {
  const backdrop = qs('#poConfirmBackdrop');
  const titleEl = qs('#poConfirmTitle');
  const descEl = qs('#poConfirmDesc');
  const okBtn = qs('#poConfirmOk');
  if (!backdrop || !titleEl || !descEl || !okBtn) return;

  const modal = state.confirmModal;
  toggleHidden(backdrop, !modal);
  if (!modal) return;

  titleEl.textContent = modal.title || '确认操作';
  descEl.textContent = modal.message || '';
  okBtn.textContent = modal.confirmLabel || '确认';
  okBtn.className = modal.danger ? 'btn btn--danger' : 'btn btn--primary';
}

function renderAuthAndPermissions(state) {
  const demo = isDemoMode();
  const needAuth = !demo && state.status === 'no_auth';
  const showTokenBtn = !demo && hasAuthToken();

  toggleHidden(qs('#poAuthGate'), !needAuth);
  toggleHidden(qs('#poDemoBanner'), !demo);
  toggleHidden(qs('#poClearTokenBtn'), !showTokenBtn);
  toggleHidden(qs('#poKpisSection'), needAuth);
  toggleHidden(qs('#poToolbarSection'), needAuth);
  toggleHidden(qs('#poWorkspace'), needAuth);

  ['#poNewBtn', '#poEmptyNewBtn', '#poExportBtn', '#poBulkSubmitBtn', '#poBulkExportBtn'].forEach((sel) => {
    const btn = qs(sel);
    if (btn) btn.disabled = demo || needAuth;
  });
}

export function renderPurchaseApp(state) {
  renderAuthAndPermissions(state);
  if (!isDemoMode() && state.status === 'no_auth') {
    renderConfirmModal(state);
    return;
  }
  renderKpis(state);
  renderFilters(state);
  renderListState(state);
  renderDrawer(state);
  renderConfirmModal(state);
}
