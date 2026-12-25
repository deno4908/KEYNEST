import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Copy, Eye, EyeOff, KeyRound, LoaderCircle, LockKeyhole, Package, Plus, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { api, post } from './api';
import { Loading, Modal } from './App';
import { SecretValue } from './SecretValue';
import './inventory-view.css';

type Entry = { id: string; state: 'available' | 'assigned' | 'shared' };
type StockPage = { items: Entry[]; total: number; page: number; page_size: number; shared: boolean };
type StockVariant = { id: string; name: string; unlimited?: boolean };
const labels = { available: 'Chưa bán', assigned: 'Đã gán đơn', shared: 'Mã dùng chung' };

export function InventoryButton({ scope, variant }: { scope: 'admin' | 'seller'; variant: StockVariant }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="button button-outline button-small inventory-view-trigger" aria-haspopup="dialog"
      aria-label={`Xem kho · ${variant.name}`} aria-expanded={open} onClick={() => setOpen(true)}><Package size={15} />Xem kho</button>
    {open && createPortal(<InventoryView scope={scope} variant={variant} close={() => setOpen(false)} />, document.body)}
  </>;
}

function InventoryView({ scope, variant, close }: { scope: 'admin' | 'seller'; variant: StockVariant; close: () => void }) {
  const [state, setState] = useState('available'), [page, setPage] = useState(1);
  const [importing, setImporting] = useState(false), [saving, setSaving] = useState(false), [revision, setRevision] = useState(0), [notice, setNotice] = useState('');
  return <Modal title={<span className="inventory-view-title"><Package size={20} />Kho mã & tài khoản</span>} close={() => !saving && close()} wide className="inventory-view-modal">
    <div className="inventory-view-intro"><div><span className="inventory-view-eyebrow">{scope === 'admin' ? 'QUẢN LÝ SẢN PHẨM' : 'KHO GIAN HÀNG'}</span><h3>{variant.name}</h3>
      <p>{importing ? 'Thêm key hoặc thông tin tài khoản để sẵn sàng giao hàng.' : 'Theo dõi từng mã, kiểm tra nội dung và bổ sung hàng tại đây.'}</p></div>
      {!variant.unlimited && !importing && <button type="button" className="button inventory-add-button" onClick={() => { setNotice(''); setImporting(true); }}><Plus size={17} />Nhập mã mới</button>}</div>
    <div className="inventory-view-body">
    {notice && <p className="inventory-view-success" role="status"><Check size={17} />{notice}</p>}
    {importing ? <InventoryImport path={`/${scope}/inventory/${variant.id}`} busy={saving} setBusy={setSaving} back={() => setImporting(false)}
      done={count => { setImporting(false); setState('available'); setPage(1); setRevision(v => v + 1); setNotice(`Đã nhập ${count} mã / tài khoản vào kho.`); }} /> :
    <InventoryPage key={`${revision}:${state}:${page}`} path={`/${scope}/variants/${variant.id}/inventory`} state={state} page={page}
      changeState={value => { setState(value); setPage(1); }} changePage={setPage} />}
    </div>
  </Modal>;
}

function InventoryImport({ path, busy, setBusy, back, done }: { path: string; busy: boolean; setBusy: (value: boolean) => void; back: () => void; done: (count: number) => void }) {
  const [mode, setMode] = useState<'keys' | 'accounts'>('keys'), [bulk, setBulk] = useState(''), [accounts, setAccounts] = useState(['']), [error, setError] = useState('');
  const entries = mode === 'keys' ? bulk.split(/\r?\n/).map(row => row.trim()).filter(Boolean) : accounts.map(row => row.trim());
  const tooLarge = new TextEncoder().encode(JSON.stringify({ entries })).length > 100 * 1024;
  const valid = !tooLarge && entries.length > 0 && entries.length <= 100 && entries.every(row => row.length > 0 && row.length <= 2000);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); if (busy || !valid) return;
    setBusy(true); setError('');
    try { await post(path, { entries }); done(entries.length); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <form className="inventory-import-form" onSubmit={submit}>
    <button type="button" className="inventory-back-button" disabled={busy} onClick={back}><ArrowLeft size={16} />Quay lại danh sách kho</button>
    <div className="inventory-import-heading"><span><Upload size={22} /></span><div><h4>Nhập hàng vào kho</h4><p>Chọn cách nhập phù hợp với nội dung giao cho khách.</p></div></div>
    <div className="inventory-import-modes" role="group" aria-label="Cách nhập kho">
      <button type="button" disabled={busy} aria-pressed={mode === 'keys'} onClick={() => setMode('keys')}><KeyRound size={18} /><span><strong>Danh sách key</strong><small>Mỗi dòng là một mã</small></span></button>
      <button type="button" disabled={busy} aria-pressed={mode === 'accounts'} onClick={() => setMode('accounts')}><Package size={18} /><span><strong>Tài khoản</strong><small>Mỗi mục có nhiều dòng</small></span></button>
    </div>
    {mode === 'keys' ? <label className="inventory-import-label">Danh sách mã<textarea aria-label="Danh sách mã" autoComplete="off" spellCheck={false} value={bulk} disabled={busy} onChange={e => setBulk(e.target.value)} rows={8} maxLength={201000}
      placeholder={'AAAA-BBBB-CCCC\nDDDD-EEEE-FFFF'} /><small>Dán tối đa 100 mã mỗi lần. Mỗi mã tối đa 2.000 ký tự.</small></label> :
      <div className="inventory-import-accounts">{accounts.map((value, index) => <div className="inventory-import-account" key={index}>
        <div><label htmlFor={`inventory-account-${index}`}>Tài khoản {index + 1}</label><button type="button" className="icon-button" aria-label={`Bỏ tài khoản ${index + 1}`} disabled={busy || accounts.length === 1} onClick={() => setAccounts(rows => rows.filter((_, n) => n !== index))}><Trash2 size={16} /></button></div>
        <textarea id={`inventory-account-${index}`} autoComplete="off" spellCheck={false} disabled={busy} value={value} maxLength={2000} rows={4} onChange={e => setAccounts(rows => rows.map((row, n) => n === index ? e.target.value : row))} placeholder={'Email / tên đăng nhập: …\nMật khẩu: …\nHướng dẫn sử dụng: …'} />
      </div>)}<button type="button" className="button button-outline" disabled={busy || accounts.length >= 100} onClick={() => setAccounts(rows => [...rows, ''])}><Plus size={16} />Thêm tài khoản</button></div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {entries.length > 100 && <p className="form-error" role="alert">Mỗi lần chỉ nhập tối đa 100 mã.</p>}
    {entries.some(row => row.length > 2000) && <p className="form-error" role="alert">Mỗi mã hoặc tài khoản tối đa 2.000 ký tự.</p>}
    {tooLarge && <p className="form-error" role="alert">Tổng nội dung vượt 100 KB. Hãy chia thành nhiều lần nhập.</p>}
    <div className="inventory-import-security"><ShieldCheck size={18} /><p>Nội dung được mã hóa khi lưu. Kiểm tra kỹ thông tin trước khi thêm vào kho.</p></div>
    <div className="inventory-import-submit"><span><strong>{entries.filter(Boolean).length}</strong> mã / tài khoản sẽ thêm</span><button className="button inventory-add-button" disabled={busy || !valid}>{busy ? <LoaderCircle size={17} /> : <Upload size={17} />}{busy ? 'Đang lưu…' : 'Lưu vào kho'}</button></div>
  </form>;
}

function InventoryPage({ path, state, page, changeState, changePage }: {
  path: string; state: string; page: number; changeState: (value: string) => void; changePage: (value: number) => void;
}) {
  const [data, setData] = useState<StockPage | null>(null), [error, setError] = useState('');
  const [values, setValues] = useState<Record<string, string>>({}), [busy, setBusy] = useState(''), [copied, setCopied] = useState('');
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const abort = new AbortController(); controller.current = abort;
    api<StockPage>(`${path}?state=${state}&page=${page}&page_size=25`, { signal: abort.signal })
      .then(setData).catch(e => { if (!abort.signal.aborted) setError(e.message); });
    return () => { abort.abort(); controller.current = null; };
  }, [path, state, page]);
  async function read(entry: Entry, copy = false) {
    if (!copy && values[entry.id] !== undefined) {
      setValues(old => { const next = { ...old }; delete next[entry.id]; return next; }); return;
    }
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setError(''); setBusy(entry.id); setCopied('');
    try {
      // A masked copy is transient; it does not reveal the value in the page.
      const value = values[entry.id] ?? (await api<{ value: string }>(`${path}/${entry.id}/reveal`, {
        method: 'POST', body: '{}', signal,
      })).value;
      if (signal.aborted) return;
      if (copy) { await navigator.clipboard.writeText(value); if (!signal.aborted) setCopied(entry.id); }
      else setValues(old => ({ ...old, [entry.id]: value }));
    } catch (e) { if (!signal.aborted) setError((e as Error).message || 'Không thể sao chép. Hãy mở mã rồi sao chép thủ công.'); }
    finally { if (!signal.aborted) setBusy(''); }
  }
  return <>
    {data && <div className="inventory-view-summary"><span className="inventory-summary-icon"><Package size={23} /></span><div><span>{data.shared ? 'NỘI DUNG GIAO HÀNG' : state === 'assigned' ? 'ĐÃ GÁN VÀO ĐƠN' : state === 'available' ? 'SẴN SÀNG GIAO' : 'TRONG KHO'}</span><strong>{data.total.toLocaleString('vi-VN')} <small>{data.shared ? 'mã dùng chung' : 'mã / tài khoản'}</small></strong></div><span className="inventory-private-badge"><LockKeyhole size={13} />Riêng tư</span></div>}
    {!data?.shared && <div className="inventory-view-filters" role="group" aria-label="Trạng thái kho">
      {(['available', 'assigned', 'all'] as const).map(value => <button type="button" key={value} aria-pressed={state === value}
        onClick={() => changeState(value)}>{value === 'all' ? 'Tất cả' : labels[value]}</button>)}
    </div>}
    {error && <p className="form-error" role="alert">{error}</p>}
    {!data ? !error && <Loading /> : <>
      <div className="inventory-view-count"><strong>Danh sách {data.shared ? 'mã dùng chung' : 'mã & tài khoản'}</strong>
        <span>{data.items.length ? `${(data.page - 1) * data.page_size + 1}–${(data.page - 1) * data.page_size + data.items.length} / ${data.total}` : '0 kết quả'}</span></div>
      <div className="inventory-view-list">
        {data.items.map((entry, index) => {
          const visible = values[entry.id] !== undefined, number = (data.page - 1) * data.page_size + index + 1;
          return <article className="inventory-view-entry" key={entry.id}>
            <div className="inventory-view-entry-meta"><span className="inventory-entry-number"><KeyRound size={14} />Mã {String(number).padStart(2, '0')}</span><span className={`inventory-entry-status is-${entry.state}`}><i />{labels[entry.state]}</span></div>
            <div className={`inventory-view-entry-content${visible ? ' is-visible' : ''}`}><code className={visible ? '' : 'is-masked'} aria-hidden={!visible}><SecretValue visible={visible} value={values[entry.id] ?? ''} mask="•••• •••• •••• ••••" /></code>
              {!visible && <span className="inventory-entry-hidden"><LockKeyhole size={12} />Nội dung đang ẩn</span>}
            </div>
            <div className="inventory-entry-footer"><span>{entry.state === 'shared' ? 'Dùng cho nhiều đơn hàng' : 'Key / thông tin tài khoản'}</span>
              <div className="inventory-entry-actions">
                <button type="button" disabled={!!busy} aria-label={`${visible ? 'Ẩn' : 'Hiện'} mã ${number}`} aria-pressed={visible}
                  onClick={() => void read(entry)}>{visible ? <EyeOff size={16} /> : <Eye size={16} />}<span>{visible ? 'Ẩn mã' : 'Hiện mã'}</span></button>
                <button type="button" disabled={!!busy} aria-label={`Sao chép mã ${number}`} onClick={() => void read(entry, true)}>
                  {copied === entry.id ? <Check size={16} /> : <Copy size={16} />}<span>Sao chép</span></button>
              </div></div>
            {busy === entry.id && <small role="status">Đang đọc mã…</small>}
            {copied === entry.id && <small role="status">Đã sao chép</small>}
          </article>;
        })}
        {!data.items.length && <div className="inventory-view-empty"><Package size={30} /><p>{data.shared ? 'Chưa thiết lập mã dùng chung cho gói này.' : 'Chưa có mã hoặc tài khoản trong bộ lọc này.'}</p></div>}
      </div>
      {!data.shared && data.total > data.page_size && <div className="inventory-view-pagination">
        <button type="button" className="button button-outline button-small" disabled={page <= 1} onClick={() => changePage(page - 1)} aria-label="Trang kho trước"><ChevronLeft size={18} /></button>
        <span>Trang {page} / {Math.ceil(data.total / data.page_size)}</span>
        <button type="button" className="button button-outline button-small" disabled={page * data.page_size >= data.total} onClick={() => changePage(page + 1)} aria-label="Trang kho sau"><ChevronRight size={18} /></button>
      </div>}
    </>}
    <p className="inventory-view-note"><ShieldCheck size={15} /><span>Chỉ bạn và người có quyền quản lý kho được xem nội dung. Lượt mở mã được ghi vào lịch sử quản trị.</span></p>
  </>;
}
