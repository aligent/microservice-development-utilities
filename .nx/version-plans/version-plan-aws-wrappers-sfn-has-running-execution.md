---
aws-wrappers: minor
---

MI-331: Add `StepFunctionsService.hasRunningExecution(stateMachineArn, opts?)`, a cheap check for whether a state machine has a `RUNNING` execution, e.g. to stop scheduled runs overlapping.

- Makes a single `ListExecutions` request and does not paginate, unlike `listExecutions`.
- Pass `{ excluding: executionArn }` from inside the state machine (the `$$.Execution.Id` context value) so the calling execution does not count itself.
