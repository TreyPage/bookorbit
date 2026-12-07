# Chapter assistance

POST /books/:bookId/chapters/assist (LibraryEditMetadata and editable book access required).

Send `{"baseRevision":"<from GET /books/:bookId/chapters>","points":[120000,900000],"discover":true}`.

Points are milliseconds on the combined audiobook timeline. Up to four points per request. Boundary mode examines ten-second windows; discovery mode examines sixty-second windows and transcribes at most two long-pause samples per point. Each sample is at most fifteen seconds. The existing Faster Whisper configuration and shared inference serialization/cache are reused. A candidate includes the sample range, a spoken heading if present, and a unique matching EPUB TOC label where available. Sample start times are approximate, not verified chapter boundaries.

The endpoint never writes chapters or modifies files; review candidates in the existing editor and save using the existing revision-protected workflow. Unknown audio durations are rejected. Audible lookup and its auto-apply rules are unchanged. This is targeted discovery, not a complete audiobook scan.
