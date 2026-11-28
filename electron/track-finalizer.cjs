const history = require('./download-history.cjs');
const { mergeReceipts } = require('./animated-video.cjs');

function createTrackFinalizer({ opts, repo, merge, mergeOptions, acknowledge, onComplete, log }) {
  const completed = new Map();
  const rejected = new Set();
  let failures = 0;
  let buffered = '';
  let chain = Promise.resolve();
  const accept = (items) => {
    for (const item of items) if (!item.trackUrls) completed.set(item.url, item);
    if (items.length) onComplete(items);
  };
  const finalize = async (raw) => {
    const items = history.receipts(JSON.stringify([raw]), { ...opts, song: true }, repo);
    try {
      mergeOptions.signal?.throwIfAborted();
      if (!items.length) throw new Error('已完成的歌曲文件未找到');
      const result = merge ? await mergeReceipts(items, mergeOptions) : { downloaded: items, failures: 0 };
      if (result.failures || !result.downloaded.length) throw new Error('歌曲后处理失败，原音频已保留');
      accept(result.downloaded);
      acknowledge({ ok: true, path: result.downloaded[0].files[0] });
    } catch (error) {
      failures++;
      for (const item of items) rejected.add(item.url);
      log(`逐首处理失败：${error.message}`);
      acknowledge({ ok: false });
    }
  };
  return {
    push(chunk) {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines) if (line.startsWith('AM_TRACK_COMPLETE ')) {
        chain = chain.then(async () => {
          let raw;
          try { raw = JSON.parse(line.slice('AM_TRACK_COMPLETE '.length)); }
          catch { failures++; acknowledge({ ok: false }); log('逐首完成消息无效，未标记为已下载'); return; }
          await finalize(raw);
        });
      }
      if (buffered.length > 1024 * 1024) buffered = buffered.slice(-65536);
    },
    async finish(output) {
      await chain;
      if (!mergeOptions.signal?.aborted) {
        // Older/custom downloaders still supply a batch JSON receipt. Process
        // only songs not finalized through the per-track protocol.
        const rest = history.receipts(output, opts, repo).filter((item) => !item.trackUrls && !completed.has(item.url) && !rejected.has(item.url));
        const result = merge ? await mergeReceipts(rest, { ...mergeOptions, requireArtwork: output.includes('Found Animation Artwork.') }) : { downloaded: rest, failures: 0 };
        failures += result.failures;
        accept(result.downloaded);
      }
      const records = [...completed.values()].map((item) => ({ track_id: item.url.split('/').at(-1), path: item.files[0], song: item.title }));
      return { downloaded: history.receipts(output + '\n' + JSON.stringify(records), opts, repo), failures };
    },
  };
}

module.exports = { createTrackFinalizer };
