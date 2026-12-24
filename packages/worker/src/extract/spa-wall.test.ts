import { describe, expect, it } from 'vitest';
import { hasSpaWallMarkers } from './spa-wall.js';

const MEGABYTE = 1024 * 1024;

describe('hasSpaWallMarkers', () => {
  it.each([
    '<div id="root"></div>',
    "<DIV class='a > b' id='app'>\n </DIV>",
    '<noscript><iframe></iframe></noscript><noscript>Please enable JavaScript.</noscript>',
    '<noscript class="x"><p>Enable\n javascript</p></noscript>',
  ])('finds the marker in %s', (html) => {
    expect(hasSpaWallMarkers(html)).toBe(true);
  });

  it.each([
    '<div id="root"><p>text</p></div>',
    '<div id="other"></div>',
    '<p>enable javascript</p><noscript>no</noscript>',
  ])('ignores %s', (html) => {
    expect(hasSpaWallMarkers(html)).toBe(false);
  });

  it.each(['<noscript>', '<div '])('scans 1 MB of %s in linear time', (unit) => {
    const html = unit.repeat(Math.ceil(MEGABYTE / unit.length));
    const started = performance.now();
    expect(hasSpaWallMarkers(html)).toBe(false);
    expect(performance.now() - started).toBeLessThan(200);
  });
});
