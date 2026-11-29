import React, { useEffect, useRef, useState } from 'react';
import type { FileEntry, MetadataCandidate, MetadataInfo, SearchItem } from '../types';
import Dialog from '../ui/Dialog';
import Button from '../ui/Button';
import Notice from '../ui/Notice';
import TextInput from '../ui/TextInput';
import Select from '../ui/Select';

interface Props { entry: FileEntry; sourceUrl: string; onClose: () => void; onDone: (warnings: string[]) => void; }

export default function MetadataRefreshDialog({ entry, sourceUrl, onClose, onDone }: Props) {
  const [url, setUrl] = useState(sourceUrl);
  const [selectedUrl, setSelectedUrl] = useState(sourceUrl);
  const [local, setLocal] = useState<MetadataInfo | null>(null);
  const [candidates, setCandidates] = useState<MetadataCandidate[]>([]);
  const [matching, setMatching] = useState(false);
  const [mode, setMode] = useState<'replace' | 'fill-missing'>(sourceUrl ? 'replace' : 'fill-missing');
  const [query, setQuery] = useState(entry.name.replace(/^\d+[.\s_-]+/, '').replace(/\.[^.]+$/, ''));
  const [results, setResults] = useState<SearchItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef('');
  const revision = useRef(0);
  const edited = useRef(false);
  const queryEdited = useRef(false);
  useEffect(() => {
    let alive = true;
    window.api.inspectMetadata(entry.path).then((info) => {
      if (!alive) return;
      if (info.ok) { setLocal(info); if (info.query && !queryEdited.current) setQuery(info.query); if (!sourceUrl && info.sourceUrl && !edited.current) { setUrl(info.sourceUrl); setSelectedUrl(info.sourceUrl); } }
      else setError(info.error || '无法读取现有元数据');
    }).catch((e) => { if (alive) setError(String(e)); });
    const off = window.api.onSearchUpdate((update) => {
      if (update.requestId === request.current && update.item?.type === 'song') {
        const item = update.item;
        setResults((prev) => prev.some((p) => p.id === item.id) ? prev : [...prev, item]);
      }
    });
    return () => { alive = false; revision.current++; off(); if (request.current) window.api.searchCancel(request.current); };
  }, [entry.path, sourceUrl]);
  const changeUrl = (value: string) => {
    edited.current = true; revision.current++; setUrl(value); setSelectedUrl(''); setCandidates([]); setResults([]); setMatching(false); setError('');
    if (request.current) window.api.searchCancel(request.current);
    request.current = ''; setSearching(false);
  };
  const readLink = async () => {
    const version = ++revision.current;
    if (request.current) window.api.searchCancel(request.current);
    request.current = ''; setSearching(false); setResults([]);
    setMatching(true); setSelectedUrl(''); setCandidates([]); setError('');
    try {
      const result = await window.api.matchMetadata(entry.path, url.trim());
      if (version !== revision.current) return;
      if (!result.ok) { setError(result.error || '读取链接失败'); return; }
      setLocal(result.local || null); setCandidates(result.candidates || []); setSelectedUrl(result.suggestedUrl || '');
      if (!result.suggestedUrl) setError('请核对下方候选歌曲并点击选择，再写入元数据。');
    } catch (e) { if (version === revision.current) setError(String(e)); }
    finally { if (version === revision.current) setMatching(false); }
  };
  const search = async () => {
    revision.current++; setMatching(false); setCandidates([]); setSelectedUrl('');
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
    } catch (e) { if (request.current === id) setError(String(e)); }
    finally { if (request.current === id) setSearching(false); }
  };
  const save = async () => {
    setSaving(true); setError('');
    try {
      const result = await window.api.refreshMetadata(entry.path, selectedUrl, mode);
      if (result.ok) onDone(result.warnings || []);
      else setError(result.error || '更新失败，原歌曲已保留');
    } catch (e) { setError(String(e)); }
    finally { setSaving(false); }
  };
  return <Dialog open title="重新获取并写入元数据" onClose={() => { if (!saving) onClose(); }} footer={<>
    <Button disabled={saving} onClick={onClose}>取消</Button>
    <Button variant="primary" disabled={saving || matching || !selectedUrl} onClick={save}>{saving ? '正在获取、写入并校验…' : '重新获取并写入'}</Button>
  </>}>
    <div className="metadata-refresh-form">
      <strong>{entry.name}</strong>
      <p>{mode === 'fill-missing' ? '补充缺失的标签、封面和歌词，已有内容会保留。' : '重新获取标签，按当前设置更新封面和歌词。'}保留音频内容和已内嵌的动态封面。</p>
      {local && <div className="metadata-local-info">现有信息：{local.title || '歌名缺失'} · {local.artist || '歌手缺失'} · {local.album || '专辑缺失'}{local.trackNumber ? ` · 第 ${local.trackNumber} 首` : ''}</div>}
      <label>更新方式<Select aria-label="元数据更新方式" value={mode} onChange={(value) => { if (!saving) setMode(value); }} options={[{ value: 'fill-missing', label: '仅补充缺失字段' }, { value: 'replace', label: '重新获取并更新已有字段' }]} /></label>
      <label>Apple Music 单曲 / 专辑链接<TextInput aria-label="元数据来源链接" value={url} disabled={saving} onChange={(e) => changeUrl(e.target.value)} placeholder="没有下载记录也可以粘贴自己找到的单曲或专辑链接" /></label>
      <Button disabled={saving || matching || !url.trim()} onClick={readLink}>{matching ? '正在读取并匹配…' : '读取链接并匹配'}</Button>
      {candidates.length > 0 && <div className="metadata-refresh-results" aria-label="链接匹配结果">{candidates.map((song) => <button type="button" key={song.id} disabled={saving} aria-pressed={selectedUrl === song.url} onClick={() => { setSelectedUrl(song.url); setError(''); }}><strong>{song.name}</strong><span>{song.artistName} · {song.albumName} · 第 {song.trackNumber || '?'} 首</span><span>{song.reasons.join('；') || '请手动核对歌曲信息'}{song.conflicts.length ? `；差异：${song.conflicts.join('、')}` : ''}</span></button>)}</div>}
      <div className="metadata-refresh-search"><TextInput aria-label="元数据搜索关键词" value={query} disabled={saving} onChange={(e) => { queryEdited.current = true; setQuery(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Enter' && query.trim() && !searching) void search(); }} /><Button disabled={saving || searching || !query.trim()} onClick={search}>{searching ? '搜索中…' : '搜索匹配歌曲'}</Button></div>
      {results.length > 0 && <div className="metadata-refresh-results" aria-label="匹配歌曲">{results.map((song) => <button type="button" key={song.id} disabled={saving} aria-pressed={selectedUrl === song.url} onClick={() => { const link = song.url || `https://music.apple.com/song/${song.id}`; edited.current = true; setUrl(link); setSelectedUrl(link); setError(''); }}><strong>{song.name}</strong><span>{song.artistName} · {song.albumName}</span></button>)}</div>}
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  </Dialog>;
}
