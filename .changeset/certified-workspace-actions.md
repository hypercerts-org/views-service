---
"@hypercerts/views-service": minor
---

Add the `certified-workspace` feed for paginated public actions by one or more authors, including activity creation and updates on activities.

Add `certified-profile` and `certified-timeline` for public account, project and activity events. Both support daily groups before pagination, typed display records and optional viewer engagement. Existing feeds retain their response shapes.

These three feeds exclude current records flagged by `hc_validation.invalid_records` when installed. Grant the reader schema `USAGE` and `SELECT` on `uri`, `cid` and `collection`. Restart the service after adding or removing the table.
