// Optional, best-effort tutorial titles from YouTube's public oEmbed endpoint.
// No API key, no cookies, no video download. Saving a note never waits for this,
// and any failure is simply ignored. A title typed by the learner is never replaced.

import { get, run } from './db.js';
import { buildWatchUrl } from './shared/youtube.js';
import { cleanText } from './textnorm.js';

export function createTitleFetcher(app, { fetchImpl = globalThis.fetch } = {}) {
  const inFlight = new Set();

  async function fetchTitle(videoId) {
    const url = `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(buildWatchUrl(videoId, null))}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(5000), headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const data = await res.json();
    return data && typeof data.title === 'string' ? cleanText(data.title, 300) : null;
  }

  return {
    request(videoId) {
      if (!app.config.fetchTitles || !videoId || inFlight.has(videoId)) return;
      const video = get(app.db, 'SELECT title FROM videos WHERE video_id = ?', videoId);
      if (!video || video.title) return;
      inFlight.add(videoId);
      fetchTitle(videoId)
        .then((title) => {
          if (title) run(app.db, "UPDATE videos SET title = ?, title_source = 'fetched' WHERE video_id = ? AND title IS NULL", title, videoId);
        })
        .catch(() => {
          // Offline, blocked or private video: the note is already saved, nothing to do.
        })
        .finally(() => inFlight.delete(videoId));
    },
  };
}
