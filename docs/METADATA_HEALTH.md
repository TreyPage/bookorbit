# Metadata Health

GET /maintenance/metadata-health?issue=identityConflict&page=1&pageSize=50 lists books in editable libraries, respecting content filters. Issues: missingTitle, missingAuthor, missingDescription, missingSeriesPosition, identityConflict, staleVerification; all is the default.

GET /maintenance/metadata-health/:bookId/evidence lists saved per-file verification identity and freshness.

GET /maintenance/metadata-health/:bookId/suggestions?fileId=123 searches the actual detected title and author rather than trusting the current book metadata. Only current, supported, high-confidence evidence is accepted. The response provides potential matching local library records and real metadata-provider candidates (including series/position where providers supply them). Suggestions are not corrections or proof of duplicate identity, and never write metadata, merge books or rename series. Review with existing metadata/merge tools.

No migrations are required. New endpoints require LibraryEditMetadata and editable library access; the existing duplicate scan and series merge APIs remain unchanged.
