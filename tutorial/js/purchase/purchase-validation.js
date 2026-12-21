/* 采购表单纯函数校验引擎：无副作用，返回字段级错误映射与首个错误字段 */

const PO_CODE_RE = /^PO-\d{4,}-\d{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarDate(str) {
  if (!DATE_RE.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateLineItem(item, index) {
  const errors = {};
  const prefix = `item_${index}_`;
  const name = String(item?.materialName || '').trim();
  const qty = Number(item?.qty);
  const unitPrice = Number(item?.unitPrice);
  const taxRate = Number(item?.taxRate ?? 0);

  if (!name) {
    errors[`${prefix}materialName`] = '请填写物料名称';
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    errors[`${prefix}qty`] = '数量必须大于 0';
  }
  if (!Number.isFinite(unitPrice) || unitPrice < 0) {
    errors[`${prefix}unitPrice`] = '单价不能为负数';
  }
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    errors[`${prefix}taxRate`] = '税率须在 0–100% 之间';
  }
  return errors;
}

export function validatePurchaseForm(payload) {
  const errors = {};
  const code = String(payload?.code || '').trim();
  const supplier = String(payload?.supplier || '').trim();
  const expectedDate = String(payload?.expectedDate || '').trim();
  const items = Array.isArray(payload?.items) ? payload.items : [];

  if (!code) {
    errors.code = '请填写采购单号';
  } else if (!PO_CODE_RE.test(code)) {
    errors.code = '单号格式须为 PO-年月-序号（如 PO-202612-001）';
  }

  if (!supplier) {
    errors.supplier = '请选择或填写供应商名称';
  }

  if (!expectedDate) {
    errors.expectedDate = '请选择预期交期';
  } else if (!isValidCalendarDate(expectedDate)) {
    errors.expectedDate = '预期交期日期无效';
  }

  if (items.length === 0) {
    errors.items = '至少需要添加一条有效采购明细';
  } else {
    items.forEach((item, idx) => {
      Object.assign(errors, validateLineItem(item, idx));
    });
  }

  const keys = Object.keys(errors);
  return {
    valid: keys.length === 0,
    errors,
    firstErrorField: keys[0] || null,
  };
}
