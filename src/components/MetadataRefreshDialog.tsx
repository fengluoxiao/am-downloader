import React, { useEffect, useRef, useState } from 'react';
import type { FileEntry, SearchItem } from '../types';
import Dialog from '../ui/Dialog';
import Button from '../ui/Button';
import Notice from '../ui/Notice';
import TextInput from '../ui/TextInput';

interface Props { entry: FileEntry; sourceUrl: string; onClose: () => void; onDone: (warnings: string[]) => void; }

export default function MetadataRefreshDialog({ entry, sourceUrl, onClose, onDone }: Props) {
  const [url, setUrl] = useState(sourceUrl);
  const [query, setQuery] = useState(entry.name.replace(/^\d+[.\s_-]+/, '').replace(/\.[^.]+$/, ''));
  const [results, setResults] = useState<SearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef('');
  useEffect(() => {
    let alive = true;
    window.api.inspectMetadata(entry.path).then((info) => {
      if (!alive) return;
      if (info.ok) { if (info.query) setQuery(info.query); if (!sourceUrl && info.sourceUrl) setUrl(info.sourceUrl); }
      else setError(info.error || '无法读取现有元数据');
    }).catch((e) => { if (alive) setError(String(e)); });
    const off = window.api.onSearchUpdate((update) => {
      if (update.requestId === request.current && update.item?.type === 'song') {
        const item = update.item;
        setResults((prev) => prev.some((p) => p.id === item.id) ? prev : [...prev, item]);
      }
    });
    return () => { alive = false; off(); if (request.current) window.api.searchCancel(request.current); };
  }, [entry.path, sourceUrl]);
  const search = async () => {
    if (request.current) window.api.searchCancel(request.current);
    const id = `metadata-${Date.now()}`; request.current = id;
    setSearching(true); setResults([]); setError('');
    try {
      const status = await window.api.getStatus();
      const response = await window.api.search({ requestId: id, term: query, storefront: status.activeStorefront || 'cn', type: 'song', mode: 'alac' });
      if (request.current !== id) return;
      if (response.error) setError(response.error);
      else if (!response.cancelled) {
        setResults((prev) => [...new Map([...prev, ...(response.results || [])].filter((r) => r.type === 'song').map((r) => [r.id, r])).values()]);
        if (!response.results?.length) setError('没有找到匹配歌曲，可以改关键词或粘贴 Apple Music 单曲链接。');
      }
    } catch (e) { setError(String(e)); }
    finally { if (request.current === id) setSearching(false); }
  };
  const save = async () => {
    setSaving(true); setError('');
    try {
      const result = await window.api.refreshMetadata(entry.path, url.trim());
      if (result.ok) onDone(result.warnings || []);
      else setError(result.error || '更新失败，原歌曲已保留');
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return <Dialog open title="重新获取并写入元数据" onClose={() => { if (!saving) onClose(); }} footer={<>
    <Button disabled={saving} onClick={onClose}>取消</Button>
    <Button variant="primary" disabled={saving || !url.trim()} onClick={save}>{saving ? '正在获取、写入并校验…' : '重新获取并写入'}</Button>
  </>}>
    <div className="metadata-refresh-form">
      <strong>{entry.name}</strong>
      <p>重新获取歌名、歌手、专辑、曲序等标签；封面和歌词按当前设置更新。保留音频内容和已内嵌的动态封面。</p>
      <label>Apple Music 单曲链接<TextInput aria-label="元数据来源链接" value={url} disabled={saving} onChange={(e) => setUrl(e.target.value)} placeholder="粘贴单曲链接，或带 ?i=歌曲编号的专辑链接" /></label>
      <div className="metadata-refresh-search"><TextInput aria-label="元数据搜索关键词" value={query} disabled={saving} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && query.trim() && !searching) void search(); }} /><Button disabled={saving || searching || !query.trim()} onClick={search}>{searching ? '搜索中…' : '搜索匹配歌曲'}</Button></div>
      {results.length > 0 && <div className="metadata-refresh-results" aria-label="匹配歌曲">{results.map((song) => <button type="button" key={song.id} disabled={saving} aria-pressed={url === song.url} onClick={() => setUrl(song.url || `https://music.apple.com/song/${song.id}`)}><strong>{song.name}</strong><span>{song.artistName} · {song.albumName}</span></button>)}</div>}
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  </Dialog>;
}
