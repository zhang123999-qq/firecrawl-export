/* 采购工作台单一状态机：集中管理列表、筛选、排序、分页、多选、抽屉与状态反馈 */

const INITIAL_FILTERS = {
  keyword: '',
  status: '',
  supplier: '',
  dateFrom: '',
  dateTo: '',
  overdueOnly: false,
};

let state = {
  items: [],
  total: 0,
  allCount: 0,
  kpis: {
    draftCount: 0,
    pendingCount: 0,
    monthTotal: 0,
    overdueCount: 0,
  },
  suppliers: [],
  filters: { ...INITIAL_FILTERS },
  sort: { field: 'updatedAt', order: 'desc' },
  page: 1,
  pageSize: 10,
  selectedIds: new Set(),
  activeId: null,
  drawerMode: 'closed', // 'closed' | 'view' | 'create' | 'edit'
  detailItem: null,
  status: 'idle', // 'idle' | 'loading' | 'refreshing' | 'error'
  errorMessage: '',
  filtersCollapsed: true,
  confirmModal: null,
};

const listeners = new Set();

export function getState() {
  return state;
}

export function setState(patchOrUpdater) {
  const patch = typeof patchOrUpdater === 'function' ? patchOrUpdater(state) : patchOrUpdater;
  if (!patch || typeof patch !== 'object') return state;
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn(state));
  return state;
}

export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getInitialFilters() {
  return { ...INITIAL_FILTERS };
}

export function hasActiveFilters(filters = state.filters) {
  return Boolean(
    filters.keyword ||
      filters.status ||
      filters.supplier ||
      filters.dateFrom ||
      filters.dateTo ||
      filters.overdueOnly
  );
}

export function resetFilters() {
  return setState({
    filters: { ...INITIAL_FILTERS },
    page: 1,
    selectedIds: new Set(),
  });
}

export function toggleSelect(id) {
  const next = new Set(state.selectedIds);
  if (next.has(id)) {
    next.delete(id);
  } else {
    next.add(id);
  }
  return setState({ selectedIds: next });
}

export function toggleSelectAll(checked) {
  const next = new Set(state.selectedIds);
  state.items.forEach((item) => {
    if (checked) {
      next.add(item.id);
    } else {
      next.delete(item.id);
    }
  });
  return setState({ selectedIds: next });
}
