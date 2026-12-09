---
microservice-util-lib: minor
---

MI-331: `logMiddleware` accepts a `skipWhenDisabled` option. When `true`, the middleware skips all work, including reading, parsing and redacting bodies, when the logger's current level would drop the line. It's off by default; don't enable it with Powertools log buffering, which keeps those lines.
