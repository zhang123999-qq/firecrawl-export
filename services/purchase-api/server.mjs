/* 最小采购工作台后端服务（仅监听 127.0.0.1:3010，原子 JSON 落盘、CSV 注入防护、幂等与乐观锁） */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePurchaseForm } from '../../tutorial/js/purchase/purchase-validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_FILE = path.join(__dirname, 'data', 'purchases.json');
const MAX_ORDERS = 2000;
const MAX_ITEMS_PER_ORDER = 100;

const SEED_ORDERS = [
  {
    id: 'po-1001',
    code: 'PO-202612-001',
    supplier: '云图算力供应链',
    status: 'pending',
    expectedDate: '2026-12-25',
    updatedAt: '2026-12-21 10:20:00',
    remark: 'SG 节点爬虫代理池扩容采购',
    items: [
      { materialName: '独享住宅代理节点月包（新加坡）', qty: 10, unitPrice: 180, taxRate: 6 },
      { materialName: '高并发出口带宽包 100Mbps', qty: 2, unitPrice: 650, taxRate: 6 },
    ],
    timeline: [
      { at: '2026-12-20 14:10', text: '创建草稿 PO-202612-001' },
      { at: '2026-12-21 10:20', text: '提交审批，等待运维负责人复核' },
    ],
  },
  {
    id: 'po-1002',
    code: 'PO-202612-002',
    supplier: '华东云原生设备有限公司',
    status: 'approved',
    expectedDate: '2026-12-18',
    updatedAt: '2026-12-19 16:45:00',
    remark: 'Phoenix 备用节点 NVMe 缓存盘（已超期待跟催）',
    items: [
      { materialName: '企业级 NVMe SSD 2TB', qty: 4, unitPrice: 1150, taxRate: 13 },
    ],
    timeline: [
      { at: '2026-12-15 09:00', text: '提交采购申请' },
      { at: '2026-12-16 11:30', text: '审批通过，已下发供应商备货' },
    ],
  },
  {
    id: 'po-1003',
    code: 'PO-202612-003',
    supplier: '星海半导体科技',
    status: 'draft',
    expectedDate: '2026-12-30',
    updatedAt: '2026-12-21 09:05:00',
    remark: '2027 Q1 无头浏览器集群内存扩容备选',
    items: [
      { materialName: 'DDR5 ECC 64GB 内存模组', qty: 6, unitPrice: 1420, taxRate: 13 },
      { materialName: '服务器导热硅脂与散热套件', qty: 6, unitPrice: 45, taxRate: 13 },
    ],
    timeline: [{ at: '2026-12-21 09:05', text: '保存为草稿' }],
  },
  {
    id: 'po-1004',
    code: 'PO-202612-004',
    supplier: '启明网络基础设施',
    status: 'completed',
    expectedDate: '2026-12-12',
    updatedAt: '2026-12-12 18:00:00',
    remark: 'Cloudflare 企业边缘证书与 DNS 托管续费',
    items: [{ materialName: '边缘安全加速年度服务包', qty: 1, unitPrice: 3600, taxRate: 6 }],
    timeline: [
      { at: '2026-12-08 11:00', text: '提交审批' },
      { at: '2026-12-09 15:20', text: '审批通过' },
      { at: '2026-12-12 18:00', text: '验收完成并归档' },
    ],
  },
  {
    id: 'po-1005',
    code: 'PO-202612-005',
    supplier: '深蓝数据存储系统',
    status: 'rejected',
    expectedDate: '2026-12-28',
    updatedAt: '2026-12-20 13:15:00',
    remark: '对象存储冷归档包（需拆分为月付重提）',
    items: [{ materialName: '对象存储归档包 50TB/年', qty: 1, unitPrice: 4800, taxRate: 6 }],
    timeline: [
      { at: '2026-12-19 17:40', text: '提交审批' },
      { at: '2026-12-20 13:15', text: '财务驳回：建议改按季度采购' },
    ],
  },
];

function nowCstStamp(minAfter = '') {
  let ms = Date.now();
  if (minAfter) {
    const prevMs = Date.parse(String(minAfter).replace(' ', 'T') + '+08:00');
    if (Number.isFinite(prevMs) && ms <= prevMs) {
      ms = prevMs + 1;
    }
  }
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 23).replace('T', ' ');
}

function cstTodayStr() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

export function sanitizeCsvCell(v) {
  const raw = String(v ?? '');
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function computeOrderAmounts(items = []) {
  let subtotal = 0;
  let taxAmount = 0;
  for (const line of items) {
    const qty = Number(line.qty) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    const taxRate = Number(line.taxRate) || 0;
    const lineSub = qty * unitPrice;
    subtotal += lineSub;
    taxAmount += lineSub * (taxRate / 100);
  }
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

  for (const o of enrichedOrders) {
    if (o.status === 'draft') draftCount += 1;
    if (o.status === 'pending') pendingCount += 1;
    if (o.isOverdue) overdueCount += 1;
    if (o.status !== 'rejected' && (o.updatedAt || '').startsWith(monthPrefix)) {
      monthTotal += o.totalAmount;
    }
  }

  return {
    draftCount,
    pendingCount,
    monthTotal: Number(monthTotal.toFixed(2)),
    overdueCount,
  };
}

function filterAndSortOrders(orders, query) {
  const todayStr = cstTodayStr();
  const all = orders.map((o) => enrichOrder(o, todayStr));
  const suppliers = Array.from(new Set(all.map((o) => o.supplier).filter(Boolean))).sort();
  const kpis = computeKpis(all, todayStr);

  const kw = (query.get('q') || query.get('keyword') || '').trim().toLowerCase();
  const status = query.get('status') || '';
  const supplier = query.get('supplier') || '';
  const dateFrom = query.get('from') || query.get('dateFrom') || '';
  const dateTo = query.get('to') || query.get('dateTo') || '';
  const overdueOnly = query.get('overdue') === '1' || query.get('overdueOnly') === '1';

  const filtered = all.filter((o) => {
    if (status && o.status !== status) return false;
    if (supplier && o.supplier !== supplier) return false;
    if (dateFrom && o.expectedDate < dateFrom) return false;
    if (dateTo && o.expectedDate > dateTo) return false;
    if (overdueOnly && !o.isOverdue) return false;
    if (kw) {
      const hay = [o.code, o.supplier, o.remark || '', ...(o.items || []).map((i) => i.materialName)]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  const sortRaw = query.get('sort') || '';
  let sortField = query.get('sortField') || 'updatedAt';
  let sortOrder = query.get('sortOrder') === 'asc' ? 'asc' : 'desc';
  if (sortRaw.includes(':')) {
    const [f, ord] = sortRaw.split(':');
    sortField = f || sortField;
    sortOrder = ord === 'asc' ? 'asc' : 'desc';
  }

  const dir = sortOrder === 'asc' ? 1 : -1;
  filtered.sort((a, b) => {
    if (sortField === 'totalAmount') return (a.totalAmount - b.totalAmount) * dir;
    return String(a[sortField] || '').localeCompare(String(b[sortField] || '')) * dir;
  });

  const page = Math.max(1, Number(query.get('page')) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(query.get('pageSize')) || 10));
  const start = (page - 1) * pageSize;

  return {
    items: filtered.slice(start, start + pageSize),
    filteredAll: filtered,
    total: filtered.length,
    allCount: all.length,
    kpis,
    suppliers,
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 1024 * 512) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大（超过 512KB 上限）'), { status: 413, code: 'PAYLOAD_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(Object.assign(new Error('请求体必须是合法 JSON'), { status: 400, code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

function checkSameOriginOrInternal(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host !== host) return false;
    } catch (_) {
      return false;
    }
  }
  return true;
}

export function createPurchaseServer({ dataFile = DEFAULT_DATA_FILE } = {}) {
  const dir = path.dirname(dataFile);
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(dataFile)) {
    fs.writeFileSync(dataFile, JSON.stringify({ purchases: SEED_ORDERS }, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  let writeQueue = Promise.resolve();

  function readStore() {
    try {
      const raw = fs.readFileSync(dataFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
      if (parsed && Array.isArray(parsed.purchases)) return parsed.purchases;
      return [];
    } catch (_) {
      return [];
    }
  }

  function atomicWriteStore(orders) {
    const tmp = path.join(dir, `.tmp-${process.pid}-${crypto.randomUUID()}.json`);
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ purchases: orders }, null, 2) + '\n', 0, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, dataFile);
  }

  function serializedMutate(fn) {
    const run = writeQueue.then(() => {
      const orders = readStore();
      const result = fn(orders);
      if (result.commit) {
        atomicWriteStore(result.orders);
      }
      return result.response;
    });
    writeQueue = run.catch(() => {});
    return run;
  }

  return http.createServer(async (req, res) => {
    if (!checkSameOriginOrInternal(req)) {
      sendJson(res, 403, { success: false, error: '禁止跨站来源访问', code: 'ORIGIN_FORBIDDEN' });
      return;
    }

    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

    try {
      if (req.method === 'GET' && pathname === '/api/po/health') {
        const orders = readStore();
        let dataBytes = 0;
        try {
          dataBytes = fs.statSync(dataFile).size;
        } catch (_) {}
        sendJson(res, 200, {
          status: 'ok',
          service: 'purchase-api',
          uptimeSec: Math.floor(process.uptime()),
          dataBytes,
          count: orders.length,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/po/export.csv') {
        const orders = readStore();
        const { filteredAll } = filterAndSortOrders(orders, parsedUrl.searchParams);
        const header = ['采购单号', '供应商', '物料摘要', '不含税小计', '税额', '价税合计', '状态', '预期交期', '更新时间'];
        const rows = filteredAll.map((o) => [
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
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="purchases-${cstTodayStr()}.csv"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(csv);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/po') {
        const orders = readStore();
        const result = filterAndSortOrders(orders, parsedUrl.searchParams);
        sendJson(res, 200, {
          success: true,
          items: result.items,
          total: result.total,
          allCount: result.allCount,
          kpis: result.kpis,
          suppliers: result.suppliers,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/po/batch') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids : [];
        const action = body.action || 'submit';
        if (!ids.length || action !== 'submit') {
          sendJson(res, 400, { success: false, error: '无效的批量操作参数', code: 'VALIDATION_ERROR' });
          return;
        }
        const out = await serializedMutate((orders) => {
          const idSet = new Set(ids);
          let updatedCount = 0;
          const next = orders.map((o) => {
            if (!idSet.has(o.id) || (o.status !== 'draft' && o.status !== 'rejected')) return o;
            updatedCount += 1;
            const stamp = nowCstStamp(o.updatedAt);
            return {
              ...o,
              status: 'pending',
              updatedAt: stamp,
              timeline: [...(o.timeline || []), { at: stamp.slice(0, 16), text: '批量提交审批' }],
            };
          });
          return { commit: updatedCount > 0, orders: next, response: { success: true, updatedCount } };
        });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/po') {
        const body = await readJsonBody(req);
        const payload = {
          code: String(body.code || body.poNo || '').trim(),
          supplier: String(body.supplier || '').trim(),
          expectedDate: String(body.expectedDate || '').trim(),
          remark: String(body.remark || '').trim(),
          items: Array.isArray(body.items) ? body.items : [],
        };
        if (payload.items.length > MAX_ITEMS_PER_ORDER) {
          sendJson(res, 400, {
            success: false,
            error: `单笔采购单明细不得超过 ${MAX_ITEMS_PER_ORDER} 行`,
            code: 'LINE_LIMIT_EXCEEDED',
          });
          return;
        }
        const check = validatePurchaseForm(payload);
        if (!check.valid) {
          sendJson(res, 400, {
            success: false,
            error: check.errors[check.firstErrorField] || '表单校验失败',
            code: 'VALIDATION_ERROR',
            errors: check.errors,
          });
          return;
        }

        const submitApproval = Boolean(body.submitApproval);
        const out = await serializedMutate((orders) => {
          if (orders.length >= MAX_ORDERS) {
            return {
              commit: false,
              orders,
              response: {
                status: 413,
                body: { success: false, error: `单文件 JSON 已达上限 ${MAX_ORDERS} 条，请归档或迁移 SQLite`, code: 'ORDER_LIMIT_EXCEEDED' },
              },
            };
          }
          if (orders.some((o) => o.code === payload.code)) {
            return {
              commit: false,
              orders,
              response: {
                status: 409,
                body: { success: false, error: `采购单号 ${payload.code} 已存在`, code: 'DUPLICATE_PO_CODE' },
              },
            };
          }
          const stamp = nowCstStamp();
          const record = {
            id: `po-${crypto.randomUUID().slice(0, 8)}`,
            code: payload.code,
            supplier: payload.supplier,
            expectedDate: payload.expectedDate,
            remark: payload.remark,
            items: payload.items.map((i) => ({
              materialName: String(i.materialName || '').trim(),
              qty: Number(i.qty),
              unitPrice: Number(i.unitPrice),
              taxRate: Number(i.taxRate ?? 0),
            })),
            status: submitApproval ? 'pending' : 'draft',
            updatedAt: stamp,
            timeline: [
              {
                at: stamp.slice(0, 16),
                text: submitApproval ? `创建并提交审批 ${payload.code}` : `保存草稿 ${payload.code}`,
              },
            ],
          };
          const next = [record, ...orders];
          return {
            commit: true,
            orders: next,
            response: { status: 201, body: { success: true, item: enrichOrder(record, cstTodayStr()) } },
          };
        });
        sendJson(res, out.status, out.body);
        return;
      }

      const idMatch = pathname.match(/^\/api\/po\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);
        if (req.method === 'GET') {
          const hit = readStore().find((o) => o.id === id);
          if (!hit) {
            sendJson(res, 404, { success: false, error: '采购单不存在', code: 'NOT_FOUND' });
            return;
          }
          sendJson(res, 200, { success: true, item: enrichOrder(hit, cstTodayStr()) });
          return;
        }

        if (req.method === 'PATCH' || req.method === 'PUT') {
          const body = await readJsonBody(req);
          const payload = {
            code: String(body.code || body.poNo || '').trim(),
            supplier: String(body.supplier || '').trim(),
            expectedDate: String(body.expectedDate || '').trim(),
            remark: String(body.remark || '').trim(),
            items: Array.isArray(body.items) ? body.items : [],
          };
          if (payload.items.length > MAX_ITEMS_PER_ORDER) {
            sendJson(res, 400, {
              success: false,
              error: `单笔采购单明细不得超过 ${MAX_ITEMS_PER_ORDER} 行`,
              code: 'LINE_LIMIT_EXCEEDED',
            });
            return;
          }
          const check = validatePurchaseForm(payload);
          if (!check.valid) {
            sendJson(res, 400, {
              success: false,
              error: check.errors[check.firstErrorField] || '表单校验失败',
              code: 'VALIDATION_ERROR',
              errors: check.errors,
            });
            return;
          }

          const submitApproval = Boolean(body.submitApproval);
          const expectedUpdatedAt = body.expectedUpdatedAt || body.updatedAt || '';
          const out = await serializedMutate((orders) => {
            const idx = orders.findIndex((o) => o.id === id);
            if (idx === -1) {
              return {
                commit: false,
                orders,
                response: { status: 404, body: { success: false, error: '采购单不存在', code: 'NOT_FOUND' } },
              };
            }
            const prev = orders[idx];
            if (expectedUpdatedAt && prev.updatedAt !== expectedUpdatedAt) {
              return {
                commit: false,
                orders,
                response: {
                  status: 409,
                  body: { success: false, error: '数据已被其他请求更新，请刷新后重试', code: 'VERSION_CONFLICT' },
                },
              };
            }
            if (orders.some((o) => o.id !== id && o.code === payload.code)) {
              return {
                commit: false,
                orders,
                response: {
                  status: 409,
                  body: { success: false, error: `采购单号 ${payload.code} 与其他单据重复`, code: 'DUPLICATE_PO_CODE' },
                },
              };
            }

            const stamp = nowCstStamp(prev.updatedAt);
            const nextStatus = submitApproval ? 'pending' : prev.status === 'rejected' ? 'draft' : prev.status;
            const updated = {
              ...prev,
              code: payload.code,
              supplier: payload.supplier,
              expectedDate: payload.expectedDate,
              remark: payload.remark,
              items: payload.items.map((i) => ({
                materialName: String(i.materialName || '').trim(),
                qty: Number(i.qty),
                unitPrice: Number(i.unitPrice),
                taxRate: Number(i.taxRate ?? 0),
              })),
              status: nextStatus,
              updatedAt: stamp,
              timeline: [
                ...(prev.timeline || []),
                { at: stamp.slice(0, 16), text: submitApproval ? '更新并提交审批' : '更新采购单内容' },
              ],
            };
            const next = [...orders];
            next[idx] = updated;
            return {
              commit: true,
              orders: next,
              response: { status: 200, body: { success: true, item: enrichOrder(updated, cstTodayStr()) } },
            };
          });
          sendJson(res, out.status, out.body);
          return;
        }

        if (req.method === 'DELETE') {
          const expectedUpdatedAt = parsedUrl.searchParams.get('expectedUpdatedAt') || '';
          const out = await serializedMutate((orders) => {
            const idx = orders.findIndex((o) => o.id === id);
            if (idx === -1) {
              return {
                commit: false,
                orders,
                response: { status: 404, body: { success: false, error: '采购单不存在', code: 'NOT_FOUND' } },
              };
            }
            if (expectedUpdatedAt && orders[idx].updatedAt !== expectedUpdatedAt) {
              return {
                commit: false,
                orders,
                response: {
                  status: 409,
                  body: { success: false, error: '数据版本冲突，请刷新后再删除', code: 'VERSION_CONFLICT' },
                },
              };
            }
            const next = orders.filter((o) => o.id !== id);
            return { commit: true, orders: next, response: { status: 200, body: { success: true, id } } };
          });
          sendJson(res, out.status, out.body);
          return;
        }
      }

      sendJson(res, 404, { success: false, error: 'Not Found', code: 'NOT_FOUND' });
    } catch (err) {
      const status = err && err.status ? err.status : 500;
      const code = err && err.code ? err.code : 'INTERNAL_ERROR';
      sendJson(res, status, { success: false, error: (err && err.message) || '服务端错误', code });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.PO_HOST || '127.0.0.1';
  const port = Number(process.env.PO_PORT) || 3010;
  const dataFile = process.env.PO_DATA_FILE || DEFAULT_DATA_FILE;
  const server = createPurchaseServer({ dataFile });
  server.listen(port, host, () => {
    console.log(`purchase-api listening on http://${host}:${port} (data=${dataFile})`);
  });
}
