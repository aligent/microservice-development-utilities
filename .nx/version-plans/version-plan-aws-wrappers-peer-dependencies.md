---
aws-wrappers: minor
---

The `@aws-sdk/*` clients and `@aws-lambda-powertools/logger` are now peer dependencies instead of regular dependencies, so the wrappers use your project's own copies, and a bundle carries a single SDK. npm (7+) and pnpm install peers automatically. With Yarn, add every peer listed in `package.json` yourself, including clients for services you don't use: the main entry imports all of them. A project with an SDK client outside the supported range now gets a peer conflict instead of a second copy.
