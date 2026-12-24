# Save the text an X post really has

Two gaps leave X posts with the wrong text:

1. **Articles.** A post that shares an X article saves only
   `https://x.com/i/article/<id>`. FxEmbed already returns the whole article in
   `status.article`, and Silo drops it.
2. **Sign-in text.** Some posts hold x.com's "Log in or sign up" page as their
   search text. A re-run cannot repair them.

**Status: approved (2026-12-24).**

## Causes of the sign-in text

- A narrow `reader` run writes the text extracted from x.com. For X that page is a
  JavaScript shell or a sign-in page, never the post.
- A full run on a link that is already `full` takes the "thin result" branch in
  `recordExtraction`. That branch saves the fresh source data but not the post
  text, so the old sign-in text stays.
- When the source API gives nothing, a full run saves the x.com page text.

## Behavior

- An X post's search text always comes from its source data: the post, its article,
  then the author's thread. The x.com page text is never saved.
- When the source API gives nothing, the text comes from the stored source data.
  With no stored source data either, the text column stays as it is.
- `retry_capture` with `fields: ["source"]` on an X post writes the source data and
  the text. It needs one FxEmbed call and no page fetch, so it is the cheap repair.
- The Reader shows the article's title and paragraphs inside the post card.
- FxEmbed gives an empty text for a post that only shares an article. The post text
  is then `https://x.com/i/article/<id>`, from the article's own id.
- A bare article link, full or shortened by X (`x.com/i/article/2074…`), is never
  search text. A run that finds nothing better leaves the text column as it is.
- List, search and MCP rows stay small: they never carry the article.

## Shape

`twitterSourceData` gains one optional field:

```ts
article: { title: string (1..500), text: string (1..100_000) }   // strict
```

This follows `feed_media.content`: long text lives in `source_data` and the summary
shapers leave it out.

Article text from `article.content.blocks`:

| Block | Text |
| --- | --- |
| text blocks | `text`, trimmed |
| `unordered-list-item` | `- ` + text |
| `ordered-list-item` | `1. `, `2. `, ... restarting after any other block type |
| `atomic` with a `MARKDOWN` entity | `entity.value.data.markdown` (code samples) |
| other `atomic` (images, embeds), empty blocks | skipped |

Blocks join with a blank line. `entityMap` is a list of `{ key, value }`; keys are
strings there and numbers in `entityRanges`, so compare them as strings.
Everything is untrusted: a wrong shape is skipped, and an article without a usable
title or any text is left out while the post itself still saves.

Search text for an article post: post text, article title, article text, thread
posts, joined by blank lines. A post text that is only the article's own
`x.com/i/article/<id>` URL is left out of it.

## Units

- **U1 core:** the `article` field; `source` and `reader` field descriptions.
- **U2 worker source:** `enrich-source/x-article.ts` maps FxEmbed's `article`;
  `twitter.ts` adds it for both the thread and the status call.
- **U3 worker enrich:** the text rules above. A fresh answer that lacks the article
  keeps the stored one. A fresh answer without a thread keeps the stored thread when
  the post text is the same (the status fallback never returns a thread). An X post
  with no text to save is `partial`, never `full`, so the Reader still offers Retry.
- **U4 API and MCP:** the API summary shape and every MCP shape omit `article`
  (MCP `get_link` already returns the same text as `extractedText`).
- **U5 web:** the type and the article in `TweetCard`, single and thread.

## Out of scope

- The article in the Trash preview, which reads the list row.
- Images, inline links and bold text inside articles.
- AI titles from article text.
- Re-running existing links, an owner decision after deploy.
