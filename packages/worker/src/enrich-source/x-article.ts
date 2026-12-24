/**
 * Maps FxEmbed's `status.article` (an X article as editor blocks) to the plain
 * text silo stores. Everything is untrusted: a wrong shape is skipped, and an
 * article with no usable title or text is left out so the post still saves.
 */

import { X_ARTICLE_TEXT_MAX, X_ARTICLE_TITLE_MAX } from '@silo/core';
import { asObject, clampText } from './json-shape.js';

type XArticle = { title: string; text: string };

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Entity keys are strings in `entityMap` and numbers in `entityRanges`. */
function entityKey(key: unknown): string | undefined {
  return typeof key === 'string' || typeof key === 'number' ? String(key) : undefined;
}

/** Drops NUL characters and lone surrogates, which Postgres rejects. */
function storable(text: string): string {
  return text.replaceAll('\0', '').replace(/\p{Surrogate}/gu, '');
}

/** The entities by key. */
function entitiesByKey(entityMap: unknown): Map<string, unknown> {
  const entities = new Map<string, unknown>();
  for (const item of asList(entityMap)) {
    const entry = asObject(item);
    const key = entityKey(entry?.key);
    if (entry && key !== undefined) entities.set(key, entry.value);
  }
  return entities;
}

/** The markdown of an atomic block's entity (a code sample); images and embeds give nothing. */
function atomicMarkdown(block: Record<string, unknown>, entities: Map<string, unknown>): string {
  for (const range of asList(block.entityRanges)) {
    const entity = asObject(entities.get(entityKey(asObject(range)?.key) ?? ''));
    const markdown = entity?.type === 'MARKDOWN' ? asObject(entity.data)?.markdown : undefined;
    if (typeof markdown === 'string') return markdown.trim();
  }
  return '';
}

function blockContent(block: Record<string, unknown>, entities: Map<string, unknown>): string {
  if (block.type === 'atomic') return atomicMarkdown(block, entities);
  return typeof block.text === 'string' ? block.text.trim() : '';
}

function listPrefix(type: unknown, number: number): string {
  if (type === 'unordered-list-item') return '- ';
  return type === 'ordered-list-item' ? `${number}. ` : '';
}

/** The blocks as text, joined by blank lines. Numbering restarts after any other block type. */
function blocksText(content: Record<string, unknown>): string {
  const entities = entitiesByKey(content.entityMap);
  const parts: string[] = [];
  let number = 0;
  for (const item of asList(content.blocks)) {
    const block = asObject(item);
    if (!block) continue;
    if (block.type !== 'ordered-list-item') number = 0;
    const text = blockContent(block, entities);
    if (!text) continue;
    if (block.type === 'ordered-list-item') number += 1;
    parts.push(`${listPrefix(block.type, number)}${text}`);
  }
  return parts.join('\n\n');
}

export function xArticle(value: unknown): XArticle | undefined {
  const article = asObject(value);
  const content = asObject(article?.content);
  if (!content || typeof article?.title !== 'string') return undefined;
  const title = clampText(storable(article.title).trim(), X_ARTICLE_TITLE_MAX);
  const text = clampText(storable(blocksText(content)).trim(), X_ARTICLE_TEXT_MAX);
  return title && text ? { title, text } : undefined;
}
