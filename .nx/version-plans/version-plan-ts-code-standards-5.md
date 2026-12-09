---
appbuilder-util-lib: patch
aws-wrappers: patch
microservice-util-lib: patch
nx-appbuilder: patch
nx-cdk: patch
nx-openapi: patch
vite-plugin-handler: patch
---

Internal cleanup from upgrading `@aligent/ts-code-standards` to 5.x: type-only imports now use `import type`, and `microservice-util-lib` modules no longer re-export symbols from other modules. Runtime behaviour, entry points and the exported API are unchanged.
