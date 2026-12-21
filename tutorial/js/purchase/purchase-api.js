/* 采购接口适配层（零硬编码凭证）：未配置凭证不发请求；正式凭证走 /api/po；?po_mode=demo 仅限只读 */

import { getCstTodayStr } from '../common/format.js';
import { requestJSON } from '../common/request.js';
import { getItem, removeItem, setItem } from '../common/storage.js';

const AUTH_KEY = 'auth_token';
const SESSION_AUTH_KEY = 'fc_po_auth_token';

const DEMO_READONLY_SEEDS = [
  {
    id: 'po-demo-1001',
    code: 'PO-202612-001',
    supplier: '云图算力供应链',
    status: 'pending',
    expectedDate: '2026-12-25',
    updatedAt: '2026-12-21 10:20:00',
    remark: '演示只读样例：SG 节点爬虫代理池扩容采购',
    items: [
      { materialName: '独享住宅代理节点月包（新加坡）', qty: 10, unitPrice: 180, taxRate: 6 },
      { materialName: '高并发出口带宽包 100Mbps', qty: 2, unitPrice: 650, taxRate: 6 },
    ],
    timeline: [
      { at: '2026-12-20 14:10', text: '创建草稿 PO-202612-001（演示样例）' },
      { at: '2026-12-21 10:20', text: '提交审批（演示样例）' },
    ],
  },
  {
    id: 'po-demo-1002',
    code: 'PO-202612-002',
    supplier: '华东云原生设备有限公司',
    status: 'approved',
    expectedDate: '2026-12-18',
    updatedAt: '2026-12-19 16:45:00',
    remark: '演示只读样例：Phoenix 备用节点 NVMe 缓存盘',
    items: [{ materialName: '企业级 NVMe SSD 2TB', qty: 4, unitPrice: 1150, taxRate: 13 }],
    timeline: [{ at: '2026-12-16 11:30', text: '审批通过（演示样例）' }],
  },
  {
    id: 'po-demo-1003',
    code: 'PO-202612-003',
    supplier: '星海半导体科技',
    status: 'draft',
    expectedDate: '2026-12-30',
    updatedAt: '2026-12-21 09:05:00',
    remark: '演示只读样例：无头浏览器集群内存扩容备选',
    items: [{ materialName: 'DDR5 ECC 64GB 内存模组', qty: 6, unitPrice: 1420, taxRate: 13 }],
    timeline: [{ at: '2026-12-21 09:05', text: '保存为草稿（演示样例）' }],
  },
  {
    id: 'po-demo-1004',
    code: 'PO-202612-004',
    supplier: '启明网络基础设施',
    status: 'completed',
    expectedDate: '2026-12-12',
    updatedAt: '2026-12-12 18:00:00',
    remark: '演示只读样例：边缘证书续费',
    items: [{ materialName: '边缘安全加速年度服务包', qty: 1, unitPrice: 3600, taxRate: 6 }],
    timeline: [{ at: '2026-12-12 18:00', text: '验收完成（演示样例）' }],
  },
  {
    id: 'po-demo-1005',
    code: 'PO-202612-005',
    supplier: '深蓝数据存储系统',
    status: 'rejected',
    expectedDate: '2026-12-28',
    updatedAt: '2026-12-20 13:15:00',
    remark: '演示只读样例：对象存储冷归档包',
    items: [{ materialName: '对象存储归档包 50TB/年', qty: 1, unitPrice: 4800, taxRate: 6 }],
    timeline: [{ at: '2026-12-20 13:15', text: '财务驳回（演示样例）' }],
  },
];

let listAbortCtrl = null;

export function isDemoMode() {
  return new URLSearchParams(window.location.search).get('po_mode') === 'demo';
}

export function getAuthToken() {
  try {
    const sess = window.sessionStorage.getItem(SESSION_AUTH_KEY);
    if (sess && sess.trim()) return sess.trim();
  } catch (_) {}
  const local = getItem(AUTH_KEY, '');
  return local && String(local).trim() ? String(local).trim() : '';
}

export function setAuthToken(token, remember = false) {
  const clean = String(token || '').trim();
  if (!clean) return;
  try {
    window.sessionStorage.setItem(SESSION_AUTH_KEY, clean);
  } catch (_) {}
  if (remember) {
    setItem(AUTH_KEY, clean);
  } else {
    removeItem(AUTH_KEY);
  }
}

export function clearAuthToken() {
  try {
    window.sessionStorage.removeItem(SESSION_AUTH_KEY);
  } catch (_) {}
  removeItem(AUTH_KEY);
}

export function hasAuthToken() {
  return Boolean(getAuthToken());
}

function getApiBase() {
  const param = new URLSearchParams(window.location.search).get('po_api');
  if (param && /^https?:\/\//i.test(param)) return param.replace(/\/+$/, '');
  return '/api/po';
}

function getAuthHeaders(extra = {}) {
  const token = getAuthToken();
  if (!token) {
    throw new Error('未配置访问凭证');
  }
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

export function computeOrderAmounts(items = []) {
  let subtotal = 0;
  let taxAmount = 0;
  items.forEach((line) => {
    const qty = Number(line.qty) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    const taxRate = Number(line.taxRate) || 0;
    const lineSub = qty * unitPrice;
    subtotal += lineSub;
    taxAmount += lineSub * (taxRate / 100);
  });
  return {
    subtotal: Number(subtotal.toFixed(2)),
    taxAmount: Number(taxAmount.toFixed(2)),
    totalAmount: Number((subtotal + taxAmount).toFixed(2)),
  };
}

function enrichOrder(order, todayStr) {
  const amounts = computeOrderAmounts(order.items);
  const itemCount = Array.isArray(order.items) ? order.items.length : 0;
  const firstMaterial = itemCount > 0 ? order.items[0].materialName : '—';
  const summary = itemCount > 1 ? `${firstMaterial} 等 ${itemCount} 项` : firstMaterial;
  const isOverdue =
    Boolean(order.expectedDate) &&
    order.expectedDate < todayStr &&
    order.status !== 'completed' &&
    order.status !== 'rejected';

  return {
    ...order,
    ...amounts,
    itemCount,
    materialSummary: summary,
    isOverdue,
  };
}

function computeKpis(enrichedOrders, todayStr) {
  const monthPrefix = todayStr.slice(0, 7);
  let draftCount = 0;
  let pendingCount = 0;
  let monthTotal = 0;
  let overdueCount = 0;
  enrichedOrders.forEach((o) => {
    if (o.status === 'draft') draftCount += 1;
    if (o.status === 'pending') pendingCount += 1;
    if (o.isOverdue) overdueCount += 1;
    if (o.status !== 'rejected' && (o.updatedAt || '').startsWith(monthPrefix)) {
      monthTotal += o.totalAmount;
    }
  });
  return { draftCount, pendingCount, monthTotal: Number(monthTotal.toFixed(2)), overdueCount };
}

export async function fetchPurchaseList({ filters, sort, page, pageSize }) {
  if (listAbortCtrl) listAbortCtrl.abort();
  listAbortCtrl = new AbortController();
  const signal = listAbortCtrl.signal;

  if (!isDemoMode()) {
    const params = new URLSearchParams({
      q: filters.keyword || '',
      status: filters.status || '',
      supplier: filters.supplier || '',
      from: filters.dateFrom || '',
      to: filters.dateTo || '',
      overdue: filters.overdueOnly ? '1' : '',
      sort: `${sort.field}:${sort.order}`,
      page: String(page),
      pageSize: String(pageSize),
    });
    const { data } = await requestJSON(`${getApiBase()}?${params.toString()}`, {
      timeoutMs: 15000,
      headers: getAuthHeaders(),
      signal,
    });
    return data;
  }

  const todayStr = getCstTodayStr();
  const all = DEMO_READONLY_SEEDS.map((o) => enrichOrder(o, todayStr));
  const suppliers = Array.from(new Set(all.map((o) => o.supplier).filter(Boolean))).sort();
  const kpis = computeKpis(all, todayStr);
  const kw = (filters.keyword || '').trim().toLowerCase();

  const filtered = all.filter((o) => {
    if (filters.status && o.status !== filters.status) return false;
    if (filters.supplier && o.supplier !== filters.supplier) return false;
    if (filters.dateFrom && o.expectedDate < filters.dateFrom) return false;
    if (filters.dateTo && o.expectedDate > filters.dateTo) return false;
    if (filters.overdueOnly && !o.isOverdue) return false;
    if (kw) {
      const hay = [o.code, o.supplier, o.remark || '', ...(o.items || []).map((i) => i.materialName)]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  const dir = sort.order === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    if (sort.field === 'totalAmount') return (a.totalAmount - b.totalAmount) * dir;
    return String(a[sort.field] || '').localeCompare(String(b[sort.field] || '')) * dir;
  });

  const start = Math.max(0, (page - 1) * pageSize);
  return {
    items: filtered.slice(start, start + pageSize),
    total: filtered.length,
    allCount: all.length,
    kpis,
    suppliers,
  };
}

export async function fetchPurchaseDetail(id) {
  if (!isDemoMode()) {
    const { data } = await requestJSON(`${getApiBase()}/${encodeURIComponent(id)}`, {
      timeoutMs: 12000,
      headers: getAuthHeaders(),
    });
    return data.item;
  }
  const hit = DEMO_READONLY_SEEDS.find((o) => o.id === id);
  if (!hit) throw new Error('采购单不存在');
  return enrichOrder(hit, getCstTodayStr());
}

export async function createPurchase(payload, submitApproval = false) {
  if (isDemoMode()) {
    throw new Error('演示只读模式禁止创建采购单');
  }
  const { data } = await requestJSON(getApiBase(), {
    method: 'POST',
    timeoutMs: 15000,
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...payload, submitApproval }),
  });
  return data.item;
}

export async function updatePurchase(id, payload, submitApproval = false, expectedUpdatedAt = '') {
  if (isDemoMode()) {
    throw new Error('演示只读模式禁止修改采购单');
  }
  const { data } = await requestJSON(`${getApiBase()}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    timeoutMs: 15000,
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...payload, submitApproval, expectedUpdatedAt }),
  });
  return data.item;
}

export async function batchSubmitPurchase(ids) {
  if (isDemoMode()) {
    throw new Error('演示只读模式禁止批量审批提交');
  }
  const { data } = await requestJSON(`${getApiBase()}/batch`, {
    method: 'POST',
    timeoutMs: 15000,
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ids, action: 'submit' }),
  });
  return data;
}

export function buildNextPoCode(knownOrders = []) {
  const prefix = `PO-${getCstTodayStr().slice(0, 7).replace('-', '')}-`;
  let maxSeq = 0;
  knownOrders.forEach((o) => {
    if (o.code && o.code.startsWith(prefix)) {
      const seq = Number(o.code.slice(prefix.length));
      if (Number.isFinite(seq) && seq > maxSeq) maxSeq = seq;
    }
  });
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

export function sanitizeCsvCell(v) {
  const raw = String(v ?? '');
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function exportPurchasesCsv(orders) {
  if (isDemoMode()) {
    throw new Error('演示只读模式禁止导出数据');
  }
  const header = ['采购单号', '供应商', '物料摘要', '不含税小计', '税额', '价税合计', '状态', '预期交期', '更新时间'];
  const rows = orders.map((o) => [
    o.code,
    o.supplier,
    o.materialSummary,
    o.subtotal,
    o.taxAmount,
    o.totalAmount,
    o.status,
    o.expectedDate,
    o.updatedAt,
  ]);
  const csv = '\uFEFF' + [header, ...rows].map((r) => r.map(sanitizeCsvCell).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `purchases-${getCstTodayStr()}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
