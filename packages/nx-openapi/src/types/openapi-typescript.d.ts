declare module 'openapi-typescript' {
    import type { Readable } from 'node:stream';
    import type { OpenAPI3, OpenAPITSOptions } from 'openapi-typescript/dist/index.js';
    import { astToString } from 'openapi-typescript/dist/index.js';
    import type ts from 'typescript';

    export default function openapiTS(
        source: string | URL | OpenAPI3 | Buffer | Readable,
        options?: OpenAPITSOptions
    ): Promise<ts.Node[]>;

    export { astToString };
}
