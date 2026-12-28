---
"@hypercerts/views-service": minor
---

Add three read-only procedures under `org.hypercerts.view`: `getAccountStats` for workspace and public profile figures, `getPortfolio` for created and funded projects, and `getFundingSummary` for account and record totals. `describeViews` lists their NSIDs in the optional `procedures` field. Existing feed IDs and cursors are unchanged.
