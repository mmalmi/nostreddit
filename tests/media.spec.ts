import { postUrl } from '../src/lib/post-url';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { WebSocket } from 'ws';
import { allowFixtureAuthors } from './helpers/graphPreferences';

const previewPng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAlgAAAFoAQAAAACjj7hBAAAAeElEQVR4nO3MMQ0AAAwDoPo33ZrYswQEkN6Jy+VyuVwul8vlcrlcLpfL5XK5XC6Xy+VyuVwul8vlcrlcLpfL5XK5XC6Xy+VyuVwul8vlcrlcLpfL5XK5XC6Xy+VyuVwul8vlcrlcLpfL5XK5XC6Xy+VyuVwul+v9NfMvFLC0d5sqAAAAAElFTkSuQmCC','base64');
const sampleWebm=Buffer.from('GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALsEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggE0TbuMU6uEHFO7a1OsggLW7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjMuMTYuMTAwV0GNTGF2ZjYzLjE2LjEwMESJiECfQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYhYxX2s58Z2TZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAvrwgDgkLCBQLqBJJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjMuMTYuMTAwc3PWY8CLY8WIWMV9rOfGdk1nyKFFo4dFTkNPREVSRIeUTGF2YzYzLjI0LjEwMCBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAyLjAwMDAwMDAwMAAfQ7Z1QRvngQCjv4EAAIBQAwCdASpAACQAAEcIhYWIhYSIAgICdaoD+AIHCNVnmY830gD+/p1r//Rxv0cb9HG/9HG/+IZ6PUxgAKOWgQDIANEBAAEQEAAYABhYL/QACIwAAKOWgQGQANEBAAEQEAAYABhYL/QACIwAAKOWgQJYANEBAAEQEAAYABhYL/QACIwAAKOWgQMgANEBAAEQEAAYABhYL/QACIwAAKOWgQPoANEBAAEQEAAYABhYL/QACIwAAKOWgQSwANEBAAEQEAAYABhYL/QACIwAAKOVgQV4ALEBAAEQEBRgAGFgv9AAIjAAo5aBBkAA0QEAARAQABgAGFgv9AAIjAAAo5aBBwgA0QEAARAQABgAGFgv9AAIjAAAHFO7a5G7j7OBALeK94EB8YIBtfCBAw==','base64');

test('photos expand, native videos autoplay by viewport and respect setting, and providers load only on demand', async ({page, context}) => {
  await allowFixtureAuthors(context);
  const photo = 'https://media.example.test/shore.jpg';
  const video = 'https://media.example.test/clip';
  const youtube = 'https://youtu.be/aqz-KE-bpKQ';
  const secret = generateSecretKey();
  const now = Math.floor(Date.now()/1000);
  const note = finalizeEvent({
    kind: 1, created_at: now, content: 'From the pier\n\n' + [photo,video,youtube].join('\n'),
    tags: [['subject','From the pier'], ['t','media-fixture'], ['imeta','url '+photo,'alt Harbor at sunset','dim 600x360'],
      ['imeta','url '+video,'m video/webm','alt Boats on the water']],
  }, secret);
  // Extra spacer posts so the feed is tall enough to scroll the video cleanly out of viewport.
  const spacers = Array.from({length: 6}, (_, i) => finalizeEvent({
    kind: 1, created_at: now - 10 - i,
    content: `Harbor log entry ${i + 1}\n\n` + 'Calm tide along the outer breakwater and clear visibility across the channel. '.repeat(8),
    tags: [['subject', `Harbor log entry ${i + 1}`], ['t', 'media-fixture']],
  }, secret));
  const relay = new WebSocket(process.env.NOSTREDDIT_TEST_RELAY_URL || 'ws://127.0.0.1:43164');
  try {
    await once(relay,'open');
    for (const ev of [note, ...spacers]) {
      const ack = once(relay,'message');
      relay.send(JSON.stringify(['EVENT',ev]));
      const [frame] = await ack;
      expect(JSON.parse(frame.toString()).slice(0,3)).toEqual(['OK',ev.id,true]);
    }
  } finally { relay.close(); }

  let providerRequests = 0;
  let videoRequests = 0;
  await page.route(photo, route => route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},
    body:previewPng}));
  await page.route('https://imgproxy.iris.to/**', route => route.fulfill({contentType:'image/png',
    headers:{'Access-Control-Allow-Origin':'*'},body:previewPng}));
  await page.route('https://vidproxy.iris.to/**', route => route.fulfill({contentType:'image/png',body:previewPng}));
  await page.route(video, route => {
    videoRequests++;
    return route.fulfill({contentType:'video/webm',headers:{'Access-Control-Allow-Origin':'*','Accept-Ranges':'bytes'},body:sampleWebm});
  });
  await page.route('https://www.youtube-nocookie.com/**', route => {
    providerRequests++;
    return route.fulfill({contentType:'text/html',body:'<title>Fixture player</title>'});
  });

  await page.goto('/t/media-fixture');
  const activeRoute = page.locator('[data-route-active="true"]');
  const feedPhoto = activeRoute.getByRole('link',{name:'Expand image: Harbor at sunset'});
  await expect(feedPhoto).toBeVisible();
  const bounds = await feedPhoto.boundingBox();
  expect(bounds!.width).toBeGreaterThan(200);
  expect(bounds!.height).toBeGreaterThan(120);

  // Native video renders directly in the feed, starts muted when in viewport, pauses on scroll-out, resumes on scroll-back.
  const feedVideo = activeRoute.locator('video').first();
  await expect(feedVideo).toHaveAttribute('src',video);
  await feedVideo.scrollIntoViewIfNeeded();
  await expect.poll(() => feedVideo.evaluate((el: HTMLVideoElement) => !el.paused && el.muted && el.loop)).toBe(true);
  await page.screenshot({path:test.info().outputPath('feed-video-autoplay.png')});

  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect.poll(() => feedVideo.evaluate((el: HTMLVideoElement) => el.paused && el.preload === 'none')).toBe(true);

  await feedVideo.scrollIntoViewIfNeeded();
  await expect.poll(() => feedVideo.evaluate((el: HTMLVideoElement) => !el.paused && el.muted)).toBe(true);

  const previews = activeRoute.getByRole('button',{name:'Show media previews',exact:true});
  await previews.click();
  await expect(previews).toHaveAttribute('aria-pressed','false');
  await expect(activeRoute.locator('.media-gallery')).toHaveCount(0);
  await page.reload();
  await expect(previews).toHaveAttribute('aria-pressed','false');
  await expect(activeRoute.locator('.media-gallery')).toHaveCount(0);
  await previews.click();
  await expect(feedPhoto).toBeVisible();
  await activeRoute.getByRole('link',{name:'From the pier',exact:true}).click();
  await expect(page).toHaveURL(url => url.pathname + url.search === postUrl(note.id,'media-fixture'));

  // Retained feed video behind the thread view stays paused.
  const inactiveFeedVideo = page.locator('[data-route-active="false"] video').first();
  await expect.poll(() => inactiveFeedVideo.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);

  const expand = activeRoute.getByRole('link',{name:'Expand image: Harbor at sunset'});
  await expect(expand).toBeVisible();
  const native = activeRoute.locator('video').first();
  await expect(native).toHaveAttribute('src',video);
  await native.scrollIntoViewIfNeeded();
  await expect.poll(() => native.evaluate(el => el instanceof HTMLVideoElement && el.controls && !el.paused && el.muted && el.loop)).toBe(true);

  // Expanding the photo pauses the video behind the viewer and resumes it on close.
  await expand.click();
  const viewer = page.getByRole('dialog',{name:'Expanded image'});
  await expect(viewer.getByRole('img',{name:'Harbor at sunset'})).toBeVisible();
  await expect.poll(() => native.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  await expect(viewer.getByRole('link',{name:'Open original'})).toHaveAttribute('href',photo);
  await viewer.getByRole('img',{name:'Harbor at sunset'}).click();
  await expect(viewer).toBeVisible();
  await page.screenshot({path:test.info().outputPath('expanded-image.png')});
  await page.mouse.click(5, 5);
  await expect(viewer).toHaveCount(0);
  await expand.click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await expand.click();
  await viewer.getByRole('button',{name:'Close image'}).click();
  await expect(viewer).toHaveCount(0);

  await native.scrollIntoViewIfNeeded();
  await expect.poll(() => native.evaluate((el: HTMLVideoElement) => !el.paused && el.muted)).toBe(true);

  // YouTube provider remains click-to-load only.
  await expect(activeRoute.getByRole('button',{name:'Load YouTube player'})).toBeVisible();
  await expect(activeRoute.locator('iframe')).toHaveCount(0);
  expect(providerRequests).toBe(0);
  await activeRoute.getByRole('button',{name:'Load YouTube player'}).click();
  await expect(activeRoute.locator('iframe[title="YouTube video player"]')).toHaveAttribute('src',
    'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ');
  await expect.poll(()=>providerRequests).toBeGreaterThan(0);

  // Disabling Autoplay videos keeps native video idle with preload="none".
  await activeRoute.getByRole('link',{name:'Settings',exact:true}).click();
  await page.locator('[data-route-active="true"]').getByRole('link',{name:'Feeds',exact:true}).click();
  const autoplayToggle = page.locator('[data-route-active="true"]').getByLabel('Autoplay videos',{exact:true});
  await expect(autoplayToggle).toBeChecked();
  await autoplayToggle.uncheck();
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(url => url.pathname + url.search === postUrl(note.id,'media-fixture'));
  await expect.poll(() => native.evaluate((el: HTMLVideoElement) => el.paused && el.preload === 'none')).toBe(true);
  const requestsBeforeReload = videoRequests;

  await expect.poll(()=>page.evaluate(async url=>Boolean(await (await caches.open('nostreddit-opened-photos-v1')).match(url)),photo)).toBe(true);
  await page.route(photo,route=>route.abort());
  await page.route('https://imgproxy.iris.to/**',route=>route.abort());
  await page.reload();
  await expect(activeRoute.locator('.image-link img').first()).toHaveAttribute('src',/^blob:/);
  await expect(activeRoute.locator('video').first()).toHaveAttribute('preload','none');
  expect(await activeRoute.locator('video').first().evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);
  expect(videoRequests).toBe(requestsBeforeReload);
  await activeRoute.getByRole('link',{name:'Expand image: Harbor at sunset'}).click();
  await expect(viewer.locator('img')).toHaveAttribute('src',/^blob:/);
});
