/* 采购工作台入口总控：协调状态订阅、URL 参数同步、焦点捕获与子模块编排 */

import { getFocusable, qs, trapFocus } from '../common/dom.js';
import {
  batchSubmitPurchase,
  clearAuthToken,
  createPurchase,
  exportPurchasesCsv,
  fetchPurchaseDetail,
  fetchPurchaseList,
  hasAuthToken,
  isDemoMode,
  setAuthToken,
  updatePurchase,
} from './purchase-api.js';
import { bindPurchaseEvents } from './purchase-events.js';
import {
  addLineItem,
  clearCurrentDraft,
  handleFormInput,
  hasDirtyChanges,
  openForm,
  removeLineItem,
  validateAndFocusForm,
} from './purchase-form.js';
import { renderPurchaseApp, showToast } from './purchase-render.js';
import {
  getInitialFilters,
  getState,
  resetFilters,
  setState,
  subscribe,
  toggleSelect,
  toggleSelectAll,
} from './purchase-state.js';

let releaseFocusTrap = null;
let lastOpenerEl = null;

function readQueryToState() {
  const sp = new URLSearchParams(window.location.search);
  const base = getInitialFilters();
  return {
    filters: {
      ...base,
      keyword: sp.get('q') || '',
      status: sp.get('status') || '',
      supplier: sp.get('supplier') || '',
      dateFrom: sp.get('from') || '',
      dateTo: sp.get('to') || '',
      overdueOnly: sp.get('overdue') === '1',
    },
    sort: {
      field: sp.get('sort') || 'updatedAt',
      order: sp.get('order') === 'asc' ? 'asc' : 'desc',
    },
    page: Math.max(1, Number(sp.get('page')) || 1),
    pageSize: [10, 20, 50].includes(Number(sp.get('pageSize'))) ? Number(sp.get('pageSize')) : 10,
  };
}

function syncStateToUrl(state) {
  const sp = new URLSearchParams();
  const { filters, sort, page, pageSize } = state;
  if (filters.keyword) sp.set('q', filters.keyword);
  if (filters.status) sp.set('status', filters.status);
  if (filters.supplier) sp.set('supplier', filters.supplier);
  if (filters.dateFrom) sp.set('from', filters.dateFrom);
  if (filters.dateTo) sp.set('to', filters.dateTo);
  if (filters.overdueOnly) sp.set('overdue', '1');
  if (sort.field !== 'updatedAt' || sort.order !== 'desc') {
    sp.set('sort', sort.field);
    sp.set('order', sort.order);
  }
  if (page > 1) sp.set('page', String(page));
  if (pageSize !== 10) sp.set('pageSize', String(pageSize));

  const nextUrl = sp.toString() ? `${window.location.pathname}?${sp.toString()}` : window.location.pathname;
  window.history.replaceState(null, '', nextUrl);
}

async function loadList({ silent = false } = {}) {
  if (!isDemoMode() && !hasAuthToken()) {
    setState({ status: 'no_auth', items: [], total: 0, errorMessage: '' });
    return;
  }
  const cur = getState();
  setState({
    status: !silent && cur.items.length === 0 ? 'loading' : 'refreshing',
    errorMessage: '',
  });

  try {
    const res = await fetchPurchaseList({
      filters: cur.filters,
      sort: cur.sort,
      page: cur.page,
      pageSize: cur.pageSize,
    });
    const totalPages = Math.max(1, Math.ceil(res.total / cur.pageSize));
    if (cur.page > totalPages) {
      setState({ page: totalPages });
      return loadList({ silent: true });
    }
    setState({
      items: res.items,
      total: res.total,
      allCount: res.allCount,
      kpis: res.kpis,
      suppliers: res.suppliers,
      status: 'idle',
    });
  } catch (err) {
    if (err && err.code === 'ABORTED') return;
    if (err && (err.status === 401 || err.status === 403)) {
      clearAuthToken();
      setState({ status: 'no_auth', items: [], total: 0, errorMessage: '' });
      showToast((err && err.message) || '凭证无效或无权限，请输入正式 Key', 'error');
      return;
    }
    setState({
      status: 'error',
      errorMessage: (err && err.message) || '加载采购数据失败',
    });
  }
}

function manageDrawerFocus(drawerMode) {
  if (releaseFocusTrap) {
    releaseFocusTrap();
    releaseFocusTrap = null;
  }
  if (drawerMode === 'closed') {
    if (lastOpenerEl && typeof lastOpenerEl.focus === 'function') {
      lastOpenerEl.focus();
      lastOpenerEl = null;
    }
    return;
  }
  const drawer = qs('#poDrawer');
  if (!drawer) return;
  if (window.innerWidth < 1400) {
    releaseFocusTrap = trapFocus(drawer);
  }
  requestAnimationFrame(() => {
    const focusables = getFocusable(drawer);
    if (focusables.length) focusables[0].focus();
  });
}

function closeDrawerImmediate() {
  clearCurrentDraft();
  setState({ drawerMode: 'closed', activeId: null, detailItem: null, confirmModal: null });
  manageDrawerFocus('closed');
}

function requestCloseDrawer() {
  const cur = getState();
  if ((cur.drawerMode === 'create' || cur.drawerMode === 'edit') && hasDirtyChanges()) {
    setState({
      confirmModal: {
        title: '放弃未保存的修改？',
        message: '表单内容已自动暂存到本地草稿，确定关闭当前编辑面板吗？',
        confirmLabel: '确认关闭',
        danger: true,
        onConfirm: () => closeDrawerImmediate(),
      },
    });
    return;
  }
  closeDrawerImmediate();
}

export function initPurchasePage() {
  const appRoot = qs('#poApp');
  if (!appRoot) return;

  subscribe((nextState) => {
    renderPurchaseApp(nextState);
  });

  const initial = readQueryToState();
  setState(initial);

  bindPurchaseEvents(appRoot, {
    onAuthSubmit(token, remember) {
      if (!String(token || '').trim()) {
        showToast('请输入正式 API Key', 'warn');
        return;
      }
      setAuthToken(token, remember);
      const input = qs('#poTokenInput');
      if (input) input.value = '';
      loadList();
    },

    onClearToken() {
      clearAuthToken();
      closeDrawerImmediate();
      setState({ status: 'no_auth', items: [], total: 0, selectedIds: new Set() });
      showToast('已清除当前访问凭证', 'info');
    },

    onKpiClick(key) {
      if (key === 'month') {
        resetFilters();
      } else if (key === 'overdue') {
        const next = !getState().filters.overdueOnly;
        setState((s) => ({ filters: { ...getInitialFilters(), overdueOnly: next }, page: 1 }));
      } else {
        const same = getState().filters.status === key;
        setState((s) => ({ filters: { ...getInitialFilters(), status: same ? '' : key }, page: 1 }));
      }
      syncStateToUrl(getState());
      loadList();
    },

    onQuickView(viewKey) {
      if (viewKey === 'all') resetFilters();
      else if (viewKey === 'overdue') setState({ filters: { ...getInitialFilters(), overdueOnly: true }, page: 1 });
      else setState({ filters: { ...getInitialFilters(), status: viewKey }, page: 1 });
      syncStateToUrl(getState());
      loadList();
    },

    onFilterChange(patch) {
      setState((s) => ({ filters: { ...s.filters, ...patch }, page: 1 }));
      syncStateToUrl(getState());
      loadList();
    },

    onSortChange(field, order) {
      setState({ sort: { field, order }, page: 1 });
      syncStateToUrl(getState());
      loadList();
    },

    onColumnSort(field) {
      const { sort } = getState();
      const order = sort.field === field && sort.order === 'asc' ? 'desc' : 'asc';
      setState({ sort: { field, order }, page: 1 });
      syncStateToUrl(getState());
      loadList();
    },

    onToggleFilters() {
      setState((s) => ({ filtersCollapsed: !s.filtersCollapsed }));
    },

    onResetFilters() {
      resetFilters();
      syncStateToUrl(getState());
      loadList();
    },

    onRefresh() {
      loadList();
    },

    onExportAll() {
      if (isDemoMode()) {
        showToast('演示只读模式禁止导出数据', 'warn');
        return;
      }
      const { items } = getState();
      if (!items.length) {
        showToast('当前列表没有可导出的采购单', 'warn');
        return;
      }
      exportPurchasesCsv(items);
      showToast(`已导出当前页 ${items.length} 笔采购单`, 'ok');
    },

    onSelectRow(id) {
      toggleSelect(id);
    },

    onSelectAll(checked) {
      toggleSelectAll(checked);
    },

    onPageDelta(delta) {
      const { page, total, pageSize } = getState();
      const maxPage = Math.max(1, Math.ceil(total / pageSize));
      const next = Math.min(maxPage, Math.max(1, page + delta));
      if (next === page) return;
      setState({ page: next });
      syncStateToUrl(getState());
      loadList();
    },

    onPageSizeChange(nextSize) {
      setState({ pageSize: nextSize, page: 1 });
      syncStateToUrl(getState());
      loadList();
    },

    onBulkSubmit() {
      if (isDemoMode()) {
        showToast('演示只读模式禁止批量审批提交', 'warn');
        return;
      }
      const ids = Array.from(getState().selectedIds);
      if (!ids.length) return;
      setState({
        confirmModal: {
          title: '批量提交审批',
          message: `将对已选 ${ids.length} 笔采购单中的草稿/已驳回单据发起审批，是否继续？`,
          confirmLabel: '确认提交',
          danger: false,
          onConfirm: async () => {
            setState({ confirmModal: null });
            try {
              const res = await batchSubmitPurchase(ids);
              setState({ selectedIds: new Set() });
              await loadList({ silent: true });
              showToast(`已成功提交 ${res.updatedCount} 笔采购单进入审批`, 'ok');
            } catch (err) {
              showToast((err && err.message) || '批量提交失败', 'error');
            }
          },
        },
      });
    },

    onBulkExport() {
      if (isDemoMode()) {
        showToast('演示只读模式禁止导出数据', 'warn');
        return;
      }
      const { items, selectedIds } = getState();
      const chosen = items.filter((i) => selectedIds.has(i.id));
      if (!chosen.length) {
        showToast('请先选择当前页采购单', 'warn');
        return;
      }
      exportPurchasesCsv(chosen);
      showToast(`已导出已选 ${chosen.length} 笔采购单`, 'ok');
    },

    onBulkClear() {
      setState({ selectedIds: new Set() });
    },

    async onOpenView(id, opener) {
      lastOpenerEl = opener || document.activeElement;
      try {
        const detail = await fetchPurchaseDetail(id);
        setState({ activeId: id, drawerMode: 'view', detailItem: detail });
        manageDrawerFocus('view');
      } catch (err) {
        showToast((err && err.message) || '读取采购单详情失败', 'error');
      }
    },

    onOpenCreate(opener) {
      if (isDemoMode() || !hasAuthToken()) {
        showToast('当前处于只读/未认证状态，无法新建采购单', 'warn');
        return;
      }
      lastOpenerEl = opener || document.activeElement;
      openForm('create', null, getState().items);
      setState({ activeId: null, drawerMode: 'create', detailItem: null });
      manageDrawerFocus('create');
    },

    async onOpenEdit(id, opener) {
      if (isDemoMode() || !hasAuthToken()) {
        showToast('演示只读模式禁止编辑采购单', 'warn');
        return;
      }
      lastOpenerEl = opener || document.activeElement;
      try {
        const detail = await fetchPurchaseDetail(id);
        openForm('edit', detail);
        setState({ activeId: id, drawerMode: 'edit', detailItem: detail });
        manageDrawerFocus('edit');
      } catch (err) {
        showToast((err && err.message) || '加载编辑数据失败', 'error');
      }
    },

    onRequestCloseDrawer: requestCloseDrawer,

    onFormInput(target) {
      handleFormInput(target);
    },

    onAddLineItem() {
      addLineItem(qs('#poDrawerBody'));
    },

    onRemoveLineItem(idx) {
      removeLineItem(idx, qs('#poDrawerBody'), getState().suppliers);
    },

    async onFormSubmit(submitApproval) {
      const bodyEl = qs('#poDrawerBody');
      const footEl = qs('#poDrawerFoot');
      const cur = getState();
      const { valid, payload } = validateAndFocusForm(bodyEl, footEl, cur.suppliers);
      if (!valid) {
        showToast('请先修正表单中的校验错误', 'warn');
        return;
      }

      try {
        let saved;
        if (cur.drawerMode === 'create') {
          saved = await createPurchase(payload, submitApproval);
        } else {
          const expectedUpdatedAt = cur.detailItem ? cur.detailItem.updatedAt : '';
          saved = await updatePurchase(cur.activeId, payload, submitApproval, expectedUpdatedAt);
        }
        clearCurrentDraft();
        setState({ activeId: saved.id, drawerMode: 'view', detailItem: saved });
        await loadList({ silent: true });
        showToast(submitApproval ? `已提交审批 ${saved.code}` : `已保存采购单 ${saved.code}`, 'ok');
      } catch (err) {
        showToast((err && err.message) || '保存采购单失败', 'error');
      }
    },

    onConfirmCancel() {
      setState({ confirmModal: null });
    },

    onConfirmOk() {
      const modal = getState().confirmModal;
      if (modal && typeof modal.onConfirm === 'function') {
        modal.onConfirm();
      }
    },

    onEscape() {
      const cur = getState();
      if (cur.confirmModal) {
        setState({ confirmModal: null });
      } else if (cur.drawerMode !== 'closed') {
        requestCloseDrawer();
      }
    },
  });

  loadList();
}
