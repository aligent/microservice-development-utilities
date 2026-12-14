/* v8 ignore start */
import type { ClientOptions } from 'openapi-fetch';
import chunkBy from './chunk-by/chunk-by.js';
import getAwsIdFromArn from './get-aws-id-from-arn/get-aws-id-from-arn.js';
import hasDefinedProperties from './has-properties-defined/has-properties-defined.js';
import {
    apiKeyAuthMiddleware,
    basicAuthMiddleware,
    oAuth10aAuthMiddleware,
    oAuth20AuthMiddleware,
} from './openapi-fetch-middlewares/authentications.js';
import type { LogMethod, LogMiddlewareOptions } from './openapi-fetch-middlewares/log.js';
import { logMiddleware } from './openapi-fetch-middlewares/log.js';
import { resignOauth10aRequest } from './openapi-fetch-middlewares/oauth10a/oauth10a.js';
import {
    createXmlParser,
    parseXmlResponse,
} from './openapi-fetch-middlewares/parse-xml-response.js';
import { requestTimeout } from './openapi-fetch-middlewares/request-timeout.js';
import { throwOnNotOk } from './openapi-fetch-middlewares/throw-on-not-ok.js';
import type { ErrorThrowingClient } from './openapi-fetch-middlewares/throwing-client.js';
import { createErrorThrowingClient } from './openapi-fetch-middlewares/throwing-client.js';
import type {
    ApiKey,
    Basic,
    OAuth10a,
    OAuth20,
} from './openapi-fetch-middlewares/types/authentications.js';
import type {
    OnRetryFn,
    RetryConditionFn,
    RetryContext,
    RetryDelayFn,
} from './openapi-fetch-middlewares/types/retry.js';
import type { HttpResponseErrorOptions } from './openapi-fetch-middlewares/utils/http-response-error.js';
import {
    HttpResponseError,
    isHttpResponseError,
} from './openapi-fetch-middlewares/utils/http-response-error.js';
import type { RedactionOptions } from './openapi-fetch-middlewares/utils/redact.js';
import type { ObjectMap, Remap } from './remap/remap.js';
import remap from './remap/remap.js';
import type { RetryFetchConfig } from './retry-fetch/retry-fetch.js';
import { retryFetch } from './retry-fetch/retry-fetch.js';
import type { RetryWrapperConfig } from './retry-wrapper/retry-wrapper.js';
import retryWrapper, { exponentialJitter } from './retry-wrapper/retry-wrapper.js';

export type {
    ApiKey,
    Basic,
    ClientOptions,
    ErrorThrowingClient,
    HttpResponseErrorOptions,
    LogMethod,
    LogMiddlewareOptions,
    OAuth10a,
    OAuth20,
    ObjectMap,
    OnRetryFn,
    RedactionOptions,
    Remap,
    RetryConditionFn,
    RetryContext,
    RetryDelayFn,
    RetryFetchConfig,
    RetryWrapperConfig,
};

export {
    apiKeyAuthMiddleware,
    basicAuthMiddleware,
    chunkBy,
    createErrorThrowingClient,
    createXmlParser,
    exponentialJitter,
    getAwsIdFromArn,
    hasDefinedProperties,
    HttpResponseError,
    isHttpResponseError,
    logMiddleware,
    oAuth10aAuthMiddleware,
    oAuth20AuthMiddleware,
    parseXmlResponse,
    remap,
    requestTimeout,
    resignOauth10aRequest,
    retryFetch,
    retryWrapper,
    throwOnNotOk,
};
