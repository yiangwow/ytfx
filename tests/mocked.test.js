import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { app, cache } from '../index.js';

vi.mock('youtube-dl-exec', () => ({ default: vi.fn() }));
global.fetch = vi.fn();

import youtubeDlExec from 'youtube-dl-exec';

const oembed = (title = 'Test Video Title') => ({
  ok: true,
  json: async () => ({ title }),
});

const jpegResponse = (width, height) => {
  const bytes = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ]);

  return {
    ok: true,
    status: 206,
    headers: new Headers({ 'content-type': 'image/jpeg' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  };
};

function mockShortsMetadata(title, width, height) {
  global.fetch.mockImplementation((url) => {
    if (url.includes('/oembed?')) return Promise.resolve(oembed(title));
    return Promise.resolve(jpegResponse(width, height));
  });
}

describe('Mocked Tests - Embed and proxy flow', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    cache.clear();
    // Embed pages start an extraction in the background (ADR-020); give those a stream to find.
    youtubeDlExec.mockResolvedValue({ url: 'https://stream.example/warm.mp4', formats: [] });
  });

  it('returns crawler metadata with a stable proxy URL without waiting for yt-dlp', async () => {
    let finishExtraction;
    youtubeDlExec.mockReturnValueOnce(new Promise((resolve) => { finishExtraction = resolve; }));
    global.fetch.mockResolvedValueOnce(oembed());

    const res = await request(app)
      .get('/watch?v=dQw4w9WgXcQ')
      .set('Host', 'embed.example.test')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('https://embed.example.test/proxy/video/dQw4w9WgXcQ');
    expect(res.text).toContain('Test Video Title');
    // The page came back while yt-dlp was still running: it started the extraction, not waited for it.
    expect(youtubeDlExec).toHaveBeenCalledTimes(1);
    expect(youtubeDlExec.mock.calls[0][0]).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    finishExtraction({ url: 'https://stream.example/warm.mp4', formats: [] });
  });

  it('keeps metadata available when yt-dlp would fail', async () => {
    youtubeDlExec.mockRejectedValueOnce(new Error('yt-dlp error'));
    global.fetch.mockResolvedValueOnce(oembed('Fallback-safe metadata'));

    const res = await request(app)
      .get('/watch?v=badVideoId')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('Fallback-safe metadata');
    // The background extraction started (a failed one retries on its own tiers, ADR-021).
    expect(youtubeDlExec).toHaveBeenCalled();
    expect(youtubeDlExec.mock.calls[0][0]).toBe('https://www.youtube.com/watch?v=badVideoId');
  });

  it('uses the fallback title when oEmbed fails', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false, status: 503 });

    const res = await request(app)
      .get('/watch?v=oembedFailure')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('<meta property="og:title" content="YouTube Video">');
  });

  it('advertises portrait Shorts metadata with exactly one og:image', async () => {
    mockShortsMetadata('Short Video', 1080, 1920);

    const res = await request(app)
      .get('/shorts/shortId123')
      .set('Host', 'embed.example.test')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('<meta property="og:image" content="https://i.ytimg.com/vi/shortId123/oar2.jpg">\n  <meta property="og:image:width" content="1080">\n  <meta property="og:image:height" content="1920">');
    // A second og:image makes Discord build a gallery, and its phone app shows only the picture.
    expect(res.text.match(/property="og:image"/g)).toHaveLength(1);
    expect(res.text).not.toContain('maxresdefault.jpg');
    expect(res.text).toContain('https://embed.example.test/proxy/video/shortId123?shorts=1');
    expect(res.text).toContain('<meta property="og:video:width" content="1080">\n  <meta property="og:video:height" content="1920">');
    expect(res.text).toContain('twitter:player:width" content="1080"');
    expect(res.text).toContain('twitter:player:height" content="1920"');
    expect(global.fetch).toHaveBeenCalledWith(
      'https://i.ytimg.com/vi/shortId123/oar2.jpg',
      expect.objectContaining({ headers: { Range: 'bytes=0-65535' } }),
    );
    expect(youtubeDlExec.mock.calls[0][0]).toBe('https://www.youtube.com/shorts/shortId123');
  });

  it('uses probed landscape dimensions for a landscape ID routed through Shorts', async () => {
    mockShortsMetadata('Landscape Video', 1920, 1080);

    const res = await request(app)
      .get('/shorts/dQw4w9WgXcQ')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('<meta property="og:image" content="https://i.ytimg.com/vi/dQw4w9WgXcQ/oar2.jpg">\n  <meta property="og:image:width" content="1920">\n  <meta property="og:image:height" content="1080">');
    expect(res.text).toContain('<meta property="og:video:width" content="1920">\n  <meta property="og:video:height" content="1080">');
    expect(res.text).toContain('twitter:player:width" content="1920"');
    expect(res.text).toContain('twitter:player:height" content="1080"');
  });

  it('preserves a probed 4:3 aspect instead of assuming every Shorts URL is portrait', async () => {
    mockShortsMetadata('4:3 Video', 320, 240);

    const res = await request(app)
      .get('/shorts/jNQXAC9IVRw')
      .set('User-Agent', 'Discordbot/2.0');

    expect(res.status).toBe(200);
    expect(res.text).toContain('<meta property="og:video:width" content="320">\n  <meta property="og:video:height" content="240">');
    expect(res.text).toContain('twitter:player:width" content="320"');
    expect(res.text).toContain('twitter:player:height" content="240"');
  });

  it('omits primary and player dimensions when the bounded thumbnail probe fails', async () => {
    global.fetch.mockImplementation((url) => {
      if (url.includes('/oembed?')) return Promise.resolve(oembed('Probe Failure'));
      return Promise.resolve({ ok: false, status: 404, body: null });
    });

    const res = await request(app)
      .get('/shorts/noThumbnail')
      .set('User-Agent', 'Discordbot/2.0');

    const primaryImageMetadata = res.text.split(
      '<meta property="og:image" content="https://i.ytimg.com/vi/noThumbnail/maxresdefault.jpg">',
    )[0];
    expect(res.status).toBe(200);
    expect(primaryImageMetadata).toContain(
      '<meta property="og:image" content="https://i.ytimg.com/vi/noThumbnail/oar2.jpg">',
    );
    expect(primaryImageMetadata).not.toContain('<meta property="og:image:width"');
    expect(res.text).not.toContain('<meta property="og:video:width"');
    expect(res.text).not.toContain('<meta name="twitter:player:width"');
  });

  it('forwards Range and streams a partial upstream response', async () => {
    youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/video.mp4', formats: [] });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 206,
      headers: new Headers({
        'content-type': 'video/mp4',
        'content-length': '4',
        'content-range': 'bytes 10-13/100',
        'accept-ranges': 'bytes',
      }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('test'));
          controller.close();
        },
      }),
    });

    const res = await request(app)
      .get('/proxy/video/stream123')
      .set('Range', 'bytes=10-13');

    expect(res.status).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 10-13/100');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.body.toString()).toBe('test');
    expect(global.fetch).toHaveBeenCalledWith('https://stream.example/video.mp4', expect.objectContaining({
      method: 'GET',
      headers: { Range: 'bytes=10-13' },
    }));
  });

  it('uses an upstream HEAD request and sends no response body', async () => {
    youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/video.mp4', formats: [] });
    global.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '100' }),
      body: null,
    });

    const res = await request(app).head('/proxy/video/head123');

    expect(res.status).toBe(200);
    expect(res.headers['content-length']).toBe('100');
    expect(res.text).toBeUndefined();
    expect(global.fetch).toHaveBeenCalledWith('https://stream.example/video.mp4', expect.objectContaining({ method: 'HEAD' }));
  });

  it('a first play reuses the extraction the embed page started', async () => {
    global.fetch.mockImplementation((url) => {
      if (url.includes('/oembed?')) return Promise.resolve(oembed());
      return Promise.resolve({ ok: true, status: 200, headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '0' }), body: null });
    });

    await request(app).get('/warmVid123').set('User-Agent', 'Discordbot/2.0').expect(200);
    expect(youtubeDlExec).toHaveBeenCalledTimes(1);
    await request(app).head('/proxy/video/warmVid123').expect(200);

    expect(youtubeDlExec).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith('https://stream.example/warm.mp4', expect.objectContaining({ method: 'HEAD' }));
  });

  it('waits for the stream URL to go live before fetching it (available_at)', async () => {
    // YouTube answers 403 on a fresh URL until available_at; fetching early broke every first play.
    const availableAt = (Date.now() + 300) / 1000;
    youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/later.mp4', formats: [], available_at: availableAt });
    let fetchedAt = 0;
    global.fetch.mockImplementationOnce(async () => {
      fetchedAt = Date.now();
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '0' }), body: null };
    });

    await request(app).head('/proxy/video/later123').expect(200);

    expect(fetchedAt).toBeGreaterThanOrEqual(availableAt * 1000);
  });

  it('returns 502 instead of forwarding an upstream media failure when the fallback download also fails', async () => {
    youtubeDlExec
      .mockResolvedValueOnce({ url: 'https://stream.example/forbidden.mp4', formats: [] })
      .mockRejectedValueOnce(new Error('download failed'));
    global.fetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: new Headers({ 'content-type': 'text/html' }),
      body: null,
    });

    const res = await request(app).get('/proxy/video/forbidden123');

    expect(res.status).toBe(502);
    expect(res.body.error).toBe('Failed to download video');
  });

  it('forwards an upstream 416 response for an unsatisfiable Range', async () => {
    youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/video.mp4', formats: [] });
    global.fetch.mockResolvedValueOnce({
      ok: false,
      status: 416,
      headers: new Headers({
        'content-range': 'bytes */100',
        'accept-ranges': 'bytes',
      }),
      body: null,
    });

    const res = await request(app)
      .get('/proxy/video/rangePastEnd')
      .set('Range', 'bytes=999-');

    expect(res.status).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */100');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(global.fetch).toHaveBeenCalledWith('https://stream.example/video.mp4', expect.objectContaining({
      method: 'GET',
      headers: { Range: 'bytes=999-' },
    }));
  });

  it('keeps regular and Shorts stream caches separate for the same ID', async () => {
    youtubeDlExec
      .mockResolvedValueOnce({ url: 'https://stream.example/watch.mp4', formats: [] })
      .mockRejectedValueOnce(new Error('shorts 720p download failed')) // ADR-023 primary, then the stream
      .mockResolvedValueOnce({ url: 'https://stream.example/shorts.mp4', formats: [] });
    global.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '1' }),
        body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); controller.close(); } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '1' }),
        body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([2])); controller.close(); } }),
      });

    await request(app).get('/proxy/video/shared123').expect(200);
    await request(app).get('/proxy/video/shared123?shorts=1').expect(200);

    expect(youtubeDlExec).toHaveBeenCalledTimes(3);
    expect(youtubeDlExec.mock.calls[0][0]).toContain('/watch?v=shared123');
    expect(youtubeDlExec.mock.calls[1][0]).toContain('/shorts/shared123');
    expect(youtubeDlExec.mock.calls[1][1].mergeOutputFormat).toBe('mp4');
    expect(youtubeDlExec.mock.calls[2][0]).toContain('/shorts/shared123');
    expect(youtubeDlExec.mock.calls[2][1].format).toBe('18');
  });

  // ADR-021: three-tier format fallback
  describe('format fallback tiers', () => {
    const VIDEOS_DIR = process.env.VIDEOS_DIR || '/tmp/ytfx_videos';
    const FAKE_MP4 = 'fake-mp4-bytes';
    const ids = [];
    const track = (id) => { ids.push(id); return id; };
    const fakeDownload = () => vi.fn(async (url, options) => {
      fs.writeFileSync(options.output.replace('%(ext)s', 'mp4'), FAKE_MP4);
    });
    const streamOk = () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '1' }),
      body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.close(); } }),
    });
    const formatError = () => Object.assign(new Error('Requested format is not available'), {
      stderr: 'ERROR: Requested format is not available',
    });

    afterEach(() => {
      for (const id of ids.splice(0)) {
        for (const name of [`${id}.mp4`, `${id}.dl.mp4`, `${id}-shorts.dl.mp4`]) {
          fs.rmSync(path.join(VIDEOS_DIR, name), { force: true });
        }
      }
    });

    it('retries with the mweb client when the default clients have no format 18', async () => {
      const id = track('tierTwo123');
      youtubeDlExec
        .mockRejectedValueOnce(formatError())
        .mockResolvedValueOnce({ url: 'https://stream.example/mweb.mp4', formats: [] });
      global.fetch.mockResolvedValueOnce(streamOk());

      await request(app).get(`/proxy/video/${id}`).expect(200);

      expect(youtubeDlExec).toHaveBeenCalledTimes(2);
      expect(youtubeDlExec.mock.calls[0][1].extractorArgs).toBeUndefined();
      expect(youtubeDlExec.mock.calls[1][1].extractorArgs).toBe('youtube:player_client=mweb');
      expect(youtubeDlExec.mock.calls[1][1].format).toBe('18');
      expect(global.fetch).toHaveBeenCalledWith('https://stream.example/mweb.mp4', expect.anything());
    });

    it('takes exactly one yt-dlp call, with no extractor args, for a normal video', async () => {
      const id = track('tierOne123');
      youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/ok.mp4', formats: [] });
      global.fetch.mockResolvedValueOnce(streamOk());

      await request(app).get(`/proxy/video/${id}`).expect(200);

      expect(youtubeDlExec).toHaveBeenCalledTimes(1);
      expect(youtubeDlExec.mock.calls[0][1].extractorArgs).toBeUndefined();
      expect(youtubeDlExec.mock.calls[0][1].format).toBe('18');
    });

    it('downloads and merges when tiers 1 and 2 both fail', async () => {
      const id = track('tierThree1');
      youtubeDlExec
        .mockRejectedValueOnce(formatError())
        .mockRejectedValueOnce(formatError())
        .mockImplementationOnce(fakeDownload());

      const res = await request(app).get(`/proxy/video/${id}`).buffer(true).parse((r, cb) => {
        const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks)));
      });

      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe(FAKE_MP4);
      expect(youtubeDlExec).toHaveBeenCalledTimes(3);
      const opts = youtubeDlExec.mock.calls[2][1];
      expect(opts.mergeOutputFormat).toBe('mp4');
      // Without a print, stdout is empty and youtube-dl-exec rejects a successful download.
      expect(opts.print).toBe('after_move:filepath');
      expect(opts.dumpJson).toBeUndefined();
      expect(opts.skipDownload).toBeUndefined();
      expect(fs.existsSync(path.join(VIDEOS_DIR, `${id}.mp4`))).toBe(true);
      expect(fs.existsSync(path.join(VIDEOS_DIR, `${id}.dl.mp4`))).toBe(false);
    });

    it('falls back to a download when the upstream stream answers 403', async () => {
      const id = track('upstream403');
      youtubeDlExec
        .mockResolvedValueOnce({ url: 'https://stream.example/denied.mp4', formats: [] })
        .mockImplementationOnce(fakeDownload());
      global.fetch.mockResolvedValueOnce({ ok: false, status: 403, headers: new Headers(), body: null });

      const res = await request(app).get(`/proxy/video/${id}`).buffer(true).parse((r, cb) => {
        const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks)));
      });

      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe(FAKE_MP4);
      expect(youtubeDlExec).toHaveBeenCalledTimes(2);
      expect(cache.has(id)).toBe(false);
    });

    it('returns 502 when all three tiers fail', async () => {
      const id = track('allFail123');
      youtubeDlExec.mockRejectedValue(formatError());

      const res = await request(app).get(`/proxy/video/${id}`);

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: 'Failed to download video' });
      expect(youtubeDlExec).toHaveBeenCalledTimes(3);
    });

    it('runs one download for two concurrent requests', async () => {
      const id = track('concurrent1');
      const download = fakeDownload();
      youtubeDlExec
        .mockRejectedValueOnce(formatError())
        .mockRejectedValueOnce(formatError())
        .mockImplementationOnce(async (url, options) => {
          await new Promise((r) => setTimeout(r, 100));
          return download(url, options);
        });

      const [a, b] = await Promise.all([
        request(app).get(`/proxy/video/${id}`),
        request(app).get(`/proxy/video/${id}`),
      ]);

      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(download).toHaveBeenCalledTimes(1);
      expect(youtubeDlExec).toHaveBeenCalledTimes(3);
    });

    it('answers HEAD for a video served from a tier-3 download', async () => {
      const id = track('headTier3');
      youtubeDlExec
        .mockRejectedValueOnce(formatError())
        .mockRejectedValueOnce(formatError())
        .mockImplementationOnce(fakeDownload());

      const res = await request(app).head(`/proxy/video/${id}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-length']).toBe(String(FAKE_MP4.length));
    });

    // ADR-023: Shorts are served at 720p from a download first.
    const readBody = (r, cb) => {
      const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks)));
    };

    it('serves a Short at 720p from a download, with no format 18 call', async () => {
      const id = track('shortDl001');
      youtubeDlExec.mockImplementationOnce(fakeDownload());

      const res = await request(app).get(`/proxy/video/${id}?shorts=1`).buffer(true).parse(readBody);

      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe(FAKE_MP4);
      expect(youtubeDlExec).toHaveBeenCalledTimes(1);
      const [url, opts] = youtubeDlExec.mock.calls[0];
      expect(url).toBe(`https://www.youtube.com/shorts/${id}`);
      expect(opts.mergeOutputFormat).toBe('mp4');
      expect(opts.formatSort).toBe('res:720');
      expect(opts.matchFilter).toBe('duration<=180');
      expect(opts.print).toBe('after_move:filepath');
      expect(opts.format).not.toBe('18');
      expect(fs.existsSync(path.join(VIDEOS_DIR, `${id}.mp4`))).toBe(true);
    });

    it('a Shorts embed warms the download, and the proxy joins it with one yt-dlp call', async () => {
      const id = track('shortWarm01');
      youtubeDlExec.mockImplementationOnce(async (url, options) => {
        await new Promise((r) => setTimeout(r, 100));
        return fakeDownload()(url, options);
      });
      global.fetch.mockImplementation((url) => {
        if (url.includes('/oembed?')) return Promise.resolve(oembed());
        return Promise.resolve(jpegResponse(1080, 1920));
      });

      await request(app).get(`/shorts/${id}`).set('User-Agent', 'Discordbot/2.0').expect(200);
      expect(youtubeDlExec).toHaveBeenCalledTimes(1);
      expect(youtubeDlExec.mock.calls[0][1].mergeOutputFormat).toBe('mp4');
      expect(youtubeDlExec.mock.calls[0][1].format).not.toBe('18');

      const res = await request(app).get(`/proxy/video/${id}?shorts=1`).buffer(true).parse(readBody);

      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe(FAKE_MP4);
      expect(youtubeDlExec).toHaveBeenCalledTimes(1);
    });

    it('falls back to the format 18 stream when the Shorts download fails', async () => {
      const id = track('shortFall01');
      youtubeDlExec
        .mockRejectedValueOnce(formatError())
        .mockResolvedValueOnce({ url: 'https://stream.example/short360.mp4', formats: [] });
      global.fetch.mockResolvedValueOnce(streamOk());

      await request(app).get(`/proxy/video/${id}?shorts=1`).expect(200);

      expect(youtubeDlExec).toHaveBeenCalledTimes(2);
      expect(youtubeDlExec.mock.calls[0][1].matchFilter).toBe('duration<=180');
      expect(youtubeDlExec.mock.calls[1][1].format).toBe('18');
      expect(youtubeDlExec.mock.calls[1][1].matchFilter).toBeUndefined();
      expect(global.fetch).toHaveBeenCalledWith('https://stream.example/short360.mp4', expect.anything());
    });

    it('skips a long video opened through /shorts/ (filter, no file) and streams it', async () => {
      const id = track('shortLong01');
      youtubeDlExec
        .mockResolvedValueOnce('') // yt-dlp exits 0 with no file: staged file missing
        .mockResolvedValueOnce({ url: 'https://stream.example/long.mp4', formats: [] });
      global.fetch.mockResolvedValueOnce(streamOk());

      await request(app).get(`/proxy/video/${id}?shorts=1`).expect(200);

      expect(youtubeDlExec).toHaveBeenCalledTimes(2);
      expect(youtubeDlExec.mock.calls[1][1].format).toBe('18');
    });

    it('keeps a watch video on the stream path: one format 18 call, no matchFilter', async () => {
      const id = track('watchKeep01');
      youtubeDlExec.mockResolvedValueOnce({ url: 'https://stream.example/watch.mp4', formats: [] });
      global.fetch.mockResolvedValueOnce(streamOk());

      await request(app).get(`/proxy/video/${id}`).expect(200);

      expect(youtubeDlExec).toHaveBeenCalledTimes(1);
      expect(youtubeDlExec.mock.calls[0][1].format).toBe('18');
      expect(youtubeDlExec.mock.calls[0][1].matchFilter).toBeUndefined();
    });

    it('answers HEAD for a Short served from the 720p download', async () => {
      const id = track('shortHead01');
      youtubeDlExec.mockImplementationOnce(fakeDownload());

      const res = await request(app).head(`/proxy/video/${id}?shorts=1`);

      expect(res.status).toBe(200);
      expect(res.headers['content-length']).toBe(String(FAKE_MP4.length));
    });
  });
});
