import { useEffect, useRef, useState } from 'react';
import { Download, FileText, Image, LoaderCircle, RotateCcw } from 'lucide-react';
import { apiBlob } from './api';
import { chatFileSize } from '../shared/chat-attachments.js';
import type { ChatAttachment as Attachment } from '../shared/chat-attachments.js';

export function ChatAttachment({ itemId, file, onImageLoad, kind = 'order' }: { itemId: string; file: Attachment; onImageLoad: () => void; kind?: 'order' | 'product' | 'thread' }) {
  const [preview, setPreview] = useState(''), [error, setError] = useState('');
  const [downloading, setDownloading] = useState(false), [attempt, setAttempt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const path = `/${kind}-chat/${itemId}/attachments/${file.id}`;
  const image = file.mime === 'image/webp';
  useEffect(() => {
    if (!image) return;
    const controller = new AbortController();
    let url = '', started = false;
    const load = async () => {
      if (started) return;
      started = true;
      try {
        const blob = await apiBlob(`${path}?thumbnail=1`, controller.signal);
        if (!controller.signal.aborted) { url = URL.createObjectURL(blob); setPreview(url); setError(''); }
      } catch (error) { if (!controller.signal.aborted) setError((error as Error).message); }
    };
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void load(); } },
      { root: root.current?.closest('.order-chat-messages') || null, rootMargin: '240px 0px' });
    if (root.current) observer.observe(root.current);
    return () => { observer.disconnect(); controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [image, path, attempt]);
  const download = async () => {
    if (downloading) return;
    setDownloading(true); setError('');
    try {
      const blob = await apiBlob(path);
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = file.name; document.body.append(link); link.click(); link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) { setError((error as Error).message); }
    finally { setDownloading(false); }
  };
  return <div ref={root} className={`chat-attachment${image ? ' chat-attachment-image' : ''}`}>
    {image && <div className="chat-attachment-thumbnail">
      {preview ? <img src={preview} alt={file.name} onLoad={onImageLoad} onError={() => { setPreview(''); setError('Không thể hiển thị ảnh. Hãy thử tải lại.'); }} /> :
        error ? <button type="button" onClick={() => { setError(''); setAttempt(attempt + 1); }}><RotateCcw size={19} />Tải lại ảnh</button> : <span><LoaderCircle size={21} className="order-chat-spinner" />Đang tải ảnh…</span>}
    </div>}
    <button type="button" className="chat-attachment-download" onClick={() => void download()} disabled={downloading} aria-label={`Tải ${file.name}`}>
      <span className="chat-attachment-type">{image ? <Image size={19} /> : <FileText size={19} />}</span>
      <span className="chat-attachment-copy"><strong>{file.name}</strong><small>{chatFileSize(file.bytes)} · {downloading ? 'Đang tải…' : 'Tải về'}</small></span>
      {downloading ? <LoaderCircle size={16} className="order-chat-spinner" /> : <Download size={16} />}
    </button>
    {error && <p className="chat-attachment-error">{error}</p>}
  </div>;
}
