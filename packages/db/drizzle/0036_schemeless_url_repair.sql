-- Library rows saved without a scheme cannot be opened: add https://. canonical_url already assumes it.
-- An '#unsafe-' canonical_url marks an address that did not parse, so such a row is left alone;
-- host:port is the exception, because the port was read as a scheme.
UPDATE "links" SET "url" = 'https://' || btrim("url", E' \t\r\n')
WHERE "feed_id" IS NULL
  AND length("url") <= 8000
  AND btrim("url", E' \t\r\n') ~* '^(([[:alnum:]_-]+\.)+[[:alpha:]][[:alnum:]-]+|((25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]?[0-9])|localhost)(:([0-9]{1,4}|[1-5][0-9]{4}))?([/?#].*)?$'
  AND ("canonical_url" NOT LIKE '%#unsafe-%' OR btrim("url", E' \t\r\n') ~ '^[^/?#:]+:[0-9]');
