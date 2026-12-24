import { expect, it } from 'vitest';
import { diagramLoadsResources } from './diagramSource';

it.each([
  'flowchart TD\n A@{ img: "/a.png", label: "}" }',
  'flowchart TD\n A@{ label: "}", "img" : "a.png" }',
  'flowchart TD\n A@{ "\\x69mg": "a.png" }',
  'flowchart TD\n A["<img src=a.png>"]',
  'flowchart TD\n A["![x](a.png)"]',
  'flowchart TD\n click A href "http://host.test"',
  'flowchart TD\n style A fill:url(//host.test/a)',
  'flowchart TD\n style A fill:url(\\2f\\2fhost.test)',
  'flowchart TD\n A["data:image/png;base64,AA"]',
])('keeps %j as text', (source) => {
  expect(diagramLoadsResources(source)).toBe(true);
});

it.each([
  'flowchart TD\n A[Load data: users] --> B[/input/] // note',
  'sequenceDiagram\n A->>B: line\\nbreak',
  'flowchart TD\n A@{ shape: rect, label: "Images" }\n style A stroke-width:3px',
])('draws %j', (source) => {
  expect(diagramLoadsResources(source)).toBe(false);
});

it('checks a large source quickly', () => {
  const start = performance.now();
  expect(diagramLoadsResources('@{ '.repeat(300_000))).toBe(false);
  expect(diagramLoadsResources('style '.repeat(150_000))).toBe(false);
  expect(performance.now() - start).toBeLessThan(1_000);
});
