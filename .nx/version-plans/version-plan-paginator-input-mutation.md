---
aws-wrappers: patch
---

Paginating methods no longer modify the input object you pass them. The SDK paginators wrote each page's continuation token back onto that object, so reusing it (for example a module-level constant in a warm Lambda) started the next walk from the last page and silently skipped items. Affects DynamoDB `paginateItems` / `paginateScan`, Step Functions `listExecutions`, Scheduler `listSchedules` / `listScheduleGroups`, and API Gateway `getRestApis` / `getResources`. A starting token you supply is still used for the first request.
