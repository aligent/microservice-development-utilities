---
microservice-util-lib: minor
---

MI-331: **Security fix: stop `HttpResponseError` and `logMiddleware` leaking credentials into logs. Upgrade recommended.**

Before this release, an `HttpResponseError` thrown by `throwOnNotOk()` held the request's headers, URL, query params and body, and the response's headers and body, unredacted. With any of the lib's auth middlewares registered, `error.toJson()`, `JSON.stringify(error)` or an error reporter would write the `Authorization` header (Basic credentials, bearer token, OAuth 1.0a header) or the `apiKeyAuthMiddleware` header to logs. `logMiddleware` logged the full URL, `params` and request/response bodies the same way.

- **Request headers on the error are now allowlisted.** Only diagnostic headers (`content-type`, `accept`, `user-agent`, `x-request-id`, …) keep their values; every other value, including `Authorization` and custom credential headers, becomes `[REDACTED]`. Header names are kept.
- **Query parameters, JSON and form-encoded body keys, and response headers** whose names contain `token`, `secret`, `passw`, `pwd`, `api-key`/`api_key`/`apikey`, `access-key`, `private-key`, `credential`, `signature`, `authorization` or `cookie`, or are exactly `key` or `sig`, are redacted in both the error and `logMiddleware` output. Nested objects and arrays under such a key keep their shape and only their leaf values are redacted. URL userinfo is dropped. Raw XML and plain-text bodies are not inspected.
- **`throwOnNotOk({ allowHeaders, redactKeys, captureBodies })`**, also accepted by `HttpResponseError.create(response, request, options?)`.
- **`logMiddleware(clientName, logger, options)`** accepts `{ logLevel, allowHeaders, redactKeys, logBody, maxBodyLength }` as its third argument. Passing a log level there still works.
- New exported types: `HttpResponseErrorOptions`, `RedactionOptions` and `LogMiddlewareOptions`.

Behaviour change: only redacted values differ. Code that read a non-allowlisted request header, or a sensitive-named body key or response header, from an `HttpResponseError` now gets `[REDACTED]`. Call signatures and the error's shape are unchanged.
