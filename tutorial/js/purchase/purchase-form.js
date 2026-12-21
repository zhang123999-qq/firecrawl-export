/* 采购表单与明细计算模块：表单渲染、实时金额汇总、字段校验反馈与本地草稿恢复 */

import { createEl, qs } from '../common/dom.js';
import { formatCurrency, getCstTodayStr } from '../common/format.js';
import { getItem, removeItem, setItem } from '../common/storage.js';
import { buildNextPoCode, computeOrderAmounts } from './purchase-api.js';
import { validatePurchaseForm } from './purchase-validation.js';

let formDraft = null;
let initialSnapshot = '';

function getDraftKey(mode, editId) {
  return mode === 'create' ? 'draft_new' : `draft_${editId}`;
}

function defaultExpectedDate() {
  const ts = Date.parse(`${getCstTodayStr()}T00:00:00Z`) + 7 * 86400000;
  return new Date(ts).toISOString().slice(0, 10);
}

function serializeForDirtyCheck(draft) {
  return JSON.stringify({
    code: draft.code,
    supplier: draft.supplier,
    expectedDate: draft.expectedDate,
    remark: draft.remark,
    items: draft.items,
  });
}

export function openForm(mode, orderData = null, knownOrders = []) {
  const editId = mode === 'edit' && orderData ? orderData.id : null;
  const draftKey = getDraftKey(mode, editId);
  const base =
    mode === 'edit' && orderData
      ? {
          code: orderData.code || '',
          supplier: orderData.supplier || '',
          expectedDate: orderData.expectedDate || defaultExpectedDate(),
          remark: orderData.remark || '',
          items: (orderData.items || []).map((i) => ({ ...i })),
        }
      : {
          code: buildNextPoCode(knownOrders),
          supplier: '',
          expectedDate: defaultExpectedDate(),
          remark: '',
          items: [{ materialName: '', qty: 1, unitPrice: 0, taxRate: 6 }],
        };

  initialSnapshot = serializeForDirtyCheck(base);
  const saved = getItem(draftKey, null);
  const restored = saved && typeof saved === 'object' ? { ...base, ...saved } : base;

  formDraft = {
    mode,
    editId,
    draftKey,
    ...restored,
    errors: {},
  };
  return formDraft;
}

export function getFormDraft() {
  return formDraft;
}

export function hasDirtyChanges() {
  if (!formDraft) return false;
  return serializeForDirtyCheck(formDraft) !== initialSnapshot;
}

export function clearCurrentDraft() {
  if (formDraft && formDraft.draftKey) {
    removeItem(formDraft.draftKey);
  }
  formDraft = null;
  initialSnapshot = '';
}

function saveDraftSnapshot() {
  if (!formDraft) return;
  setItem(formDraft.draftKey, {
    code: formDraft.code,
    supplier: formDraft.supplier,
    expectedDate: formDraft.expectedDate,
    remark: formDraft.remark,
    items: formDraft.items,
  });
}

function buildFieldGroup({ id, label, type = 'text', value = '', name, error = '', full = false, listId = '' }) {
  const errId = `${id}_err`;
  const inputAttrs = {
    id,
    name,
    type: type === 'textarea' ? undefined : type,
    className: type === 'textarea' ? 'field-textarea' : 'field-input',
    value: type === 'textarea' ? undefined : value,
    'data-po-field': name,
    'aria-invalid': error ? 'true' : undefined,
    'aria-describedby': error ? errId : undefined,
    list: listId || undefined,
  };
  const control =
    type === 'textarea'
      ? createEl('textarea', inputAttrs, value)
      : createEl('input', inputAttrs);

  return createEl(
    'div',
    { className: full ? 'po-form-group po-form-group--full' : 'po-form-group' },
    [
      createEl('label', { for: id, text: label }),
      control,
      createEl('div', { id: errId, className: 'po-field-error', text: error || '' }),
    ]
  );
}

function buildLineRow(item, idx, errors) {
  const prefix = `item_${idx}_`;
  const makeNumInput = (field, labelText, val, step = '1') => {
    const key = `${prefix}${field}`;
    const err = errors[key] || '';
    const inputId = `poLine_${idx}_${field}`;
    const errId = `${inputId}_err`;
    return createEl('div', { className: 'po-form-group' }, [
      createEl('label', { for: inputId, text: labelText }),
      createEl('input', {
        id: inputId,
        type: 'number',
        step,
        className: 'field-input',
        value: val,
        'data-line-index': idx,
        'data-line-field': field,
        'aria-invalid': err ? 'true' : undefined,
        'aria-describedby': err ? errId : undefined,
      }),
      createEl('div', { id: errId, className: 'po-field-error', text: err }),
    ]);
  };

  const matKey = `${prefix}materialName`;
  const matErr = errors[matKey] || '';
  const matId = `poLine_${idx}_materialName`;
  const matErrId = `${matId}_err`;

  return createEl('div', { className: 'po-line-row', dataset: { lineRow: idx } }, [
    createEl('div', { className: 'po-form-group' }, [
      createEl('label', { for: matId, text: `物料 #${idx + 1} *` }),
      createEl('input', {
        id: matId,
        type: 'text',
        className: 'field-input',
        placeholder: '物料或服务名称',
        value: item.materialName || '',
        'data-line-index': idx,
        'data-line-field': 'materialName',
        'aria-invalid': matErr ? 'true' : undefined,
        'aria-describedby': matErr ? matErrId : undefined,
      }),
      createEl('div', { id: matErrId, className: 'po-field-error', text: matErr }),
    ]),
    makeNumInput('qty', '数量 *', item.qty ?? 1, '1'),
    makeNumInput('unitPrice', '单价(¥)', item.unitPrice ?? 0, '0.01'),
    makeNumInput('taxRate', '税率%', item.taxRate ?? 6, '1'),
    createEl('div', { className: 'po-form-group' }, [
      createEl('label', { text: '操作' }),
      createEl('button', {
        type: 'button',
        className: 'btn btn--danger btn--sm',
        text: '删行',
        'data-remove-line': idx,
        'aria-label': `删除第 ${idx + 1} 条明细`,
      }),
    ]),
  ]);
}

function updateSummaryDom(root) {
  if (!formDraft) return;
  const { subtotal, taxAmount, totalAmount } = computeOrderAmounts(formDraft.items);
  const subEl = qs('#poFormSubtotal', root);
  const taxEl = qs('#poFormTax', root);
  const totEl = qs('#poFormTotal', root);
  if (subEl) subEl.textContent = formatCurrency(subtotal);
  if (taxEl) taxEl.textContent = formatCurrency(taxAmount);
  if (totEl) totEl.textContent = formatCurrency(totalAmount);
}

export function renderFormIntoDrawer(bodyEl, footEl, supplierOptions = []) {
  if (!formDraft || !bodyEl || !footEl) return;
  bodyEl.textContent = '';
  footEl.textContent = '';

  const errors = formDraft.errors || {};
  const formEl = createEl('form', { id: 'poEditForm', novalidate: true });

  const datalist = createEl(
    'datalist',
    { id: 'poSupplierOptions' },
    supplierOptions.map((s) => createEl('option', { value: s }))
  );

  const baseGrid = createEl('div', { className: 'po-form-grid' }, [
    buildFieldGroup({
      id: 'poField_code',
      name: 'code',
      label: '采购单号 *',
      value: formDraft.code,
      error: errors.code,
    }),
    buildFieldGroup({
      id: 'poField_supplier',
      name: 'supplier',
      label: '供应商 *',
      value: formDraft.supplier,
      error: errors.supplier,
      listId: 'poSupplierOptions',
    }),
    buildFieldGroup({
      id: 'poField_expectedDate',
      name: 'expectedDate',
      type: 'date',
      label: '预期交期 *',
      value: formDraft.expectedDate,
      error: errors.expectedDate,
    }),
    buildFieldGroup({
      id: 'poField_remark',
      name: 'remark',
      type: 'textarea',
      label: '采购说明 / 备注',
      value: formDraft.remark,
      full: true,
    }),
  ]);

  const linesWrap = createEl('div', { className: 'po-line-items' }, [
    createEl('div', { className: 'po-line-items__head' }, [
      createEl('strong', { text: '采购明细行' }),
      createEl('button', {
        type: 'button',
        id: 'poAddLineBtn',
        className: 'btn btn--sm',
        text: '+ 添加明细行',
      }),
    ]),
    createEl('div', {
      id: 'poField_items_err',
      className: 'po-field-error',
      text: errors.items || '',
    }),
    createEl(
      'div',
      { id: 'poLineItemsList' },
      formDraft.items.map((item, idx) => buildLineRow(item, idx, errors))
    ),
  ]);

  const { subtotal, taxAmount, totalAmount } = computeOrderAmounts(formDraft.items);
  const summaryBox = createEl('div', { className: 'po-summary-box' }, [
    createEl('div', { className: 'po-summary-row' }, [
      createEl('span', { className: 'muted', text: '不含税小计' }),
      createEl('span', { id: 'poFormSubtotal', className: 'u-mono', text: formatCurrency(subtotal) }),
    ]),
    createEl('div', { className: 'po-summary-row' }, [
      createEl('span', { className: 'muted', text: '预估税额' }),
      createEl('span', { id: 'poFormTax', className: 'u-mono', text: formatCurrency(taxAmount) }),
    ]),
    createEl('div', { className: 'po-summary-row po-summary-row--total' }, [
      createEl('span', { text: '价税合计' }),
      createEl('span', { id: 'poFormTotal', className: 'u-mono', text: formatCurrency(totalAmount) }),
    ]),
  ]);

  formEl.appendChild(datalist);
  formEl.appendChild(baseGrid);
  formEl.appendChild(linesWrap);
  formEl.appendChild(summaryBox);
  bodyEl.appendChild(formEl);

  footEl.appendChild(
    createEl('button', { type: 'button', id: 'poFormCancelBtn', className: 'btn btn--ghost', text: '取消' })
  );
  footEl.appendChild(
    createEl('button', {
      type: 'button',
      id: 'poFormDraftBtn',
      className: 'btn',
      text: '保存草稿',
      dataset: { submitMode: 'draft' },
    })
  );
  footEl.appendChild(
    createEl('button', {
      type: 'button',
      id: 'poFormSubmitBtn',
      className: 'btn btn--primary',
      text: '提交审批',
      dataset: { submitMode: 'submit' },
    })
  );
}

export function handleFormInput(target) {
  if (!formDraft || !(target instanceof HTMLElement)) return;
  const field = target.dataset.poField;
  if (field) {
    formDraft[field] = target.value;
    if (formDraft.errors[field]) {
      delete formDraft.errors[field];
      target.removeAttribute('aria-invalid');
      const errNode = document.getElementById(`poField_${field}_err`);
      if (errNode) errNode.textContent = '';
    }
    saveDraftSnapshot();
    return;
  }

  const lineIdxAttr = target.dataset.lineIndex;
  const lineField = target.dataset.lineField;
  if (lineIdxAttr !== undefined && lineField) {
    const idx = Number(lineIdxAttr);
    const line = formDraft.items[idx];
    if (!line) return;
    line[lineField] = lineField === 'materialName' ? target.value : target.value === '' ? '' : Number(target.value);

    const errKey = `item_${idx}_${lineField}`;
    if (formDraft.errors[errKey]) {
      delete formDraft.errors[errKey];
      target.removeAttribute('aria-invalid');
      const errNode = document.getElementById(`poLine_${idx}_${lineField}_err`);
      if (errNode) errNode.textContent = '';
    }
    saveDraftSnapshot();
    updateSummaryDom(document);
  }
}

export function addLineItem(bodyEl) {
  if (!formDraft) return;
  formDraft.items.push({ materialName: '', qty: 1, unitPrice: 0, taxRate: 6 });
  delete formDraft.errors.items;
  saveDraftSnapshot();

  const listEl = qs('#poLineItemsList', bodyEl);
  if (listEl) {
    const idx = formDraft.items.length - 1;
    listEl.appendChild(buildLineRow(formDraft.items[idx], idx, formDraft.errors));
    const itemsErr = qs('#poField_items_err', bodyEl);
    if (itemsErr) itemsErr.textContent = '';
    updateSummaryDom(bodyEl);
    const newInput = qs(`#poLine_${idx}_materialName`, bodyEl);
    if (newInput) newInput.focus();
  }
}

export function removeLineItem(idx, bodyEl, supplierOptions) {
  if (!formDraft) return;
  if (formDraft.items.length <= 1) {
    formDraft.errors.items = '至少保留一条采购明细';
    const itemsErr = qs('#poField_items_err', bodyEl);
    if (itemsErr) itemsErr.textContent = formDraft.errors.items;
    return;
  }
  formDraft.items.splice(idx, 1);
  saveDraftSnapshot();
  const footEl = qs('#poDrawerFoot');
  renderFormIntoDrawer(bodyEl, footEl, supplierOptions);
}

export function validateAndFocusForm(bodyEl, footEl, supplierOptions) {
  if (!formDraft) return { valid: false, payload: null };
  const payload = {
    code: String(formDraft.code || '').trim(),
    supplier: String(formDraft.supplier || '').trim(),
    expectedDate: String(formDraft.expectedDate || '').trim(),
    remark: String(formDraft.remark || '').trim(),
    items: formDraft.items.map((item) => ({
      materialName: String(item.materialName || '').trim(),
      qty: Number(item.qty),
      unitPrice: Number(item.unitPrice),
      taxRate: Number(item.taxRate ?? 0),
    })),
  };

  const result = validatePurchaseForm(payload);
  formDraft.errors = result.errors;
  if (!result.valid) {
    renderFormIntoDrawer(bodyEl, footEl, supplierOptions);
    const firstKey = result.firstErrorField;
    let focusTarget = null;
    if (firstKey === 'items') {
      focusTarget = qs('#poAddLineBtn', bodyEl);
    } else if (firstKey && firstKey.startsWith('item_')) {
      const parts = firstKey.split('_');
      focusTarget = qs(`#poLine_${parts[1]}_${parts[2]}`, bodyEl);
    } else if (firstKey) {
      focusTarget = qs(`#poField_${firstKey}`, bodyEl);
    }
    if (focusTarget) focusTarget.focus();
    return { valid: false, payload: null };
  }
  return { valid: true, payload };
}
