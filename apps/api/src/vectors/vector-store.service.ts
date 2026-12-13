import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DataType,
  MetricType,
  MilvusClient,
  RRFRanker,
  type SearchResultData,
} from '@zilliz/milvus2-sdk-node';

import {
  HYBRID_RRF_K,
  HYBRID_TEXT_BYTES,
  hasHybridSchema,
  hybridFields,
  hybridFunction,
} from './hybrid-schema.js';
import { VectorStoreError, assertMilvusSuccess } from './vector-store-error.js';
import {
  assertCollectionName,
  milvusClientConfig,
  vectorStoreConfig,
} from './vector-store.config.js';

export interface ChunkReference {
  chunkId: string;
  fileId: string;
}

export interface ChunkVector extends ChunkReference {
  index: number;
  vector: readonly number[];
  content: string;
}

export interface VectorSearchOptions {
  limit?: number;
  fileId?: string;
  excludeFileIds?: readonly string[];
}

export interface VectorMatch {
  chunkId: string;
  fileId: string;
  index: number;
  score: number;
}

export const MAX_VECTOR_AUDIT_PAGE_SIZE = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const WRITE_BATCH_SIZE = 128;

function parseCollectionDescription(description: string): unknown {
  try {
    return JSON.parse(description);
  } catch {
    return undefined;
  }
}

@Injectable()
export class VectorStoreService implements OnModuleDestroy {
  private client?: MilvusClient;
  private settings?: ReturnType<typeof vectorStoreConfig>;
  private ready?: Promise<MilvusClient>;
  private closed = false;
  private hybrid = false;

  constructor(private readonly config: ConfigService) {}

  async ensureCollection() {
    await this.connection();
    return this.target();
  }

  async ensureHybridCollection() {
    await this.connection();
    if (!this.hybrid) {
      throw new VectorStoreError(
        'Hybrid search requires a new MILVUS_COLLECTION and a rebuilt index',
        'schema_mismatch',
      );
    }
    return this.target();
  }

  target() {
    const { collection, model, dimensions } = this.readSettings();
    return { collection, model, dimensions };
  }

  async upsert(chunks: readonly ChunkVector[]) {
    const settings = this.readSettings();
    const ids = new Set<string>();
    // Validate the entire request before writing the first batch.
    for (const chunk of chunks) {
      this.validateId(chunk.chunkId);
      this.validateId(chunk.fileId);
      this.validateVector(chunk.vector);
      if (
        typeof chunk.content !== 'string' ||
        !chunk.content.trim() ||
        chunk.content.includes('\0') ||
        Buffer.byteLength(chunk.content, 'utf8') > HYBRID_TEXT_BYTES
      ) {
        throw new VectorStoreError(
          'Chunk content must be nonempty text within 65535 UTF-8 bytes',
          'invalid_input',
        );
      }
      if (
        !Number.isInteger(chunk.index) ||
        chunk.index < 0 ||
        chunk.index > 2147483647 ||
        ids.has(chunk.chunkId)
      ) {
        throw new VectorStoreError(
          'Chunk indices must be nonnegative Int32 values and IDs must be unique',
          'invalid_input',
        );
      }
      ids.add(chunk.chunkId);
    }
    if (chunks.length === 0) return { count: 0 };

    return this.operation(async () => {
      const client = await this.connection();
      for (let offset = 0; offset < chunks.length; offset += WRITE_BATCH_SIZE) {
        const batch = chunks.slice(offset, offset + WRITE_BATCH_SIZE);
        const response = await client.upsert({
          collection_name: settings.collection,
          data: batch.map((chunk) => ({
            chunk_id: chunk.chunkId,
            file_id: chunk.fileId,
            chunk_index: chunk.index,
            embedding: [...chunk.vector],
            ...(this.hybrid ? { content: chunk.content } : {}),
          })),
        });
        assertMilvusSuccess(response.status);
        if (
          response.err_index.length > 0 ||
          Number(response.upsert_cnt) !== batch.length
        ) {
          throw new VectorStoreError(
            'Milvus did not acknowledge every vector in the batch',
            'unavailable',
            true,
          );
        }
      }
      return { count: chunks.length };
    });
  }

  async search(
    vector: readonly number[],
    options: VectorSearchOptions = {},
  ): Promise<VectorMatch[]> {
    this.validateVector(vector);
    const { limit, filter } = this.searchOptions(options);

    return this.operation(async () => {
      const client = await this.connection();
      const response = await client.search({
        collection_name: this.settings!.collection,
        anns_field: 'embedding',
        data: [...vector],
        limit,
        params: { ef: Math.max(64, limit) },
        // SDK 3.x treats numeric Strong (0) as falsy. Use the validated
        // collection's Strong default and explicitly return its custom primary key.
        output_fields: ['chunk_id', 'file_id', 'chunk_index'],
        ...(filter ? { filter } : {}),
      });
      assertMilvusSuccess(response.status);
      return this.searchResults(response.results, options, limit);
    });
  }

  async hybridSearch(
    text: string,
    vector: readonly number[],
    options: VectorSearchOptions = {},
  ): Promise<VectorMatch[]> {
    this.validateVector(vector);
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      Array.from(text).length > 1000 ||
      text.includes('\0')
    ) {
      throw new VectorStoreError('Invalid hybrid search text', 'invalid_input');
    }
    const { limit, filter } = this.searchOptions(options);
    const candidates = Math.max(50, limit);
    return this.operation(async () => {
      await this.ensureHybridCollection();
      const response = await this.client!.hybridSearch({
        collection_name: this.settings!.collection,
        data: [
          {
            anns_field: 'embedding',
            data: [...vector],
            params: {
              ef: Math.max(64, candidates),
              topk: candidates,
              metric_type: MetricType.COSINE,
            },
            ...(filter ? { expr: filter } : {}),
          },
          {
            anns_field: 'sparse_embedding',
            data: text,
            params: { topk: candidates, metric_type: MetricType.BM25 },
            ...(filter ? { expr: filter } : {}),
          },
        ],
        limit,
        rerank: RRFRanker(HYBRID_RRF_K),
        output_fields: ['chunk_id', 'file_id', 'chunk_index'],
      });
      assertMilvusSuccess(response.status);
      return this.searchResults(response.results, options, limit);
    });
  }

  private searchOptions(options: VectorSearchOptions) {
    const limit = options.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new VectorStoreError(
        'Vector search limit must be between 1 and 100',
        'invalid_input',
      );
    }
    if (options.fileId !== undefined) this.validateId(options.fileId);
    const excluded = [...new Set(options.excludeFileIds ?? [])];
    excluded.forEach((id) => this.validateId(id));
    const filters: string[] = [];
    if (options.fileId)
      filters.push(`file_id == ${JSON.stringify(options.fileId)}`);
    if (excluded.length)
      filters.push(`file_id not in ${JSON.stringify(excluded)}`);

    return { limit, filter: filters.join(' and ') };
  }

  private searchResults(
    rows: SearchResultData[],
    options: VectorSearchOptions,
    limit: number,
  ) {
    const excluded = options.excludeFileIds ?? [];
    const matches: VectorMatch[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (
        typeof row.chunk_id !== 'string' ||
        !UUID.test(row.chunk_id) ||
        typeof row.file_id !== 'string' ||
        !UUID.test(row.file_id) ||
        !Number.isInteger(row.chunk_index) ||
        row.chunk_index < 0 ||
        row.chunk_index > 2147483647 ||
        !Number.isFinite(row.score) ||
        seen.has(row.chunk_id) ||
        (options.fileId !== undefined && row.file_id !== options.fileId) ||
        excluded.includes(row.file_id as string)
      ) {
        throw new VectorStoreError(
          'Milvus returned an invalid search result',
          'invalid_response',
        );
      }
      seen.add(row.chunk_id);
      matches.push({
        chunkId: row.chunk_id as string,
        fileId: row.file_id as string,
        index: row.chunk_index as number,
        score: row.score,
      });
    }
    if (matches.length > limit)
      throw new VectorStoreError(
        'Milvus exceeded the search limit',
        'invalid_response',
      );
    return matches;
  }

  async deleteByFile(fileId: string) {
    this.validateId(fileId);
    await this.operation(async () => {
      const client = await this.connection();
      const response = await client.delete({
        collection_name: this.settings!.collection,
        filter: `file_id == ${JSON.stringify(fileId)}`,
      });
      assertMilvusSuccess(response.status);
    });
  }

  async onModuleDestroy() {
    this.closed = true;
    await this.ready?.catch(() => undefined);
    await this.client?.closeConnection();
    this.client = undefined;
  }

  async deleteFromCollection(fileId: string, collection: string) {
    this.validateId(fileId);
    await this.withExistingCollection(collection, async (client) => {
      const result = await client.delete({
        collection_name: collection,
        filter: `file_id == ${JSON.stringify(fileId)}`,
      });
      assertMilvusSuccess(result.status);
    });
  }

  async readStoredChunk({
    chunkId,
    fileId,
    index,
    collection,
  }: ChunkReference & { index: number; collection: string }) {
    this.validateId(chunkId);
    this.validateId(fileId);
    return this.withExistingCollection(collection, async (client) => {
      const { model, dimensions } = await this.describeStoredIndex(
        client,
        collection,
      );

      const result = await client.get({
        collection_name: collection,
        ids: [chunkId],
        output_fields: ['chunk_id', 'file_id', 'chunk_index', 'embedding'],
      });
      assertMilvusSuccess(result.status);
      if (result.data.length === 0) return null;
      const [row] = result.data;
      const vector: unknown[] = Array.isArray(row.embedding)
        ? Array.from(row.embedding)
        : [];
      if (
        result.data.length !== 1 ||
        row.chunk_id !== chunkId ||
        row.file_id !== fileId ||
        row.chunk_index !== index ||
        vector.length !== dimensions ||
        !vector.every(
          (value): value is number =>
            typeof value === 'number' && Number.isFinite(value),
        )
      ) {
        throw new VectorStoreError(
          'Milvus returned an invalid chunk vector',
          'invalid_response',
        );
      }
      return { collection, model, dimensions, vector };
    });
  }

  async listChunkReferences(collection: string, limit: number, after?: string) {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_VECTOR_AUDIT_PAGE_SIZE
    )
      throw new VectorStoreError(
        `Vector audit limit must be between 1 and ${MAX_VECTOR_AUDIT_PAGE_SIZE}`,
        'invalid_input',
      );
    if (after !== undefined) this.validateId(after);

    const page = await this.withExistingCollection(
      collection,
      async (client) => {
        await this.validateChunkReferenceFields(client, collection);
        const result = await client.query({
          collection_name: collection,
          filter: after ? `chunk_id > ${JSON.stringify(after)}` : '',
          output_fields: ['chunk_id', 'file_id'],
          order_by_fields: 'chunk_id:asc',
          limit: limit + 1,
        });
        assertMilvusSuccess(result.status);
        if (result.data.length > limit + 1)
          throw new VectorStoreError(
            'Milvus exceeded the audit page limit',
            'invalid_response',
          );

        let previous = after ?? '';
        const rows = result.data.map(
          ({ chunk_id: chunkId, file_id: fileId }) => {
            if (
              typeof chunkId !== 'string' ||
              !UUID.test(chunkId) ||
              chunkId <= previous ||
              typeof fileId !== 'string' ||
              !UUID.test(fileId)
            ) {
              throw new VectorStoreError(
                'Milvus returned an invalid or unordered chunk reference',
                'invalid_response',
              );
            }
            previous = chunkId;
            return { chunkId, fileId };
          },
        );
        return {
          items: rows.slice(0, limit),
          nextCursor: rows.length > limit ? rows[limit - 1].chunkId : null,
        };
      },
    );
    if (!page)
      throw new VectorStoreError(
        'Milvus collection was not found',
        'invalid_input',
      );
    return page;
  }

  async findChunkReference(collection: string, chunkId: string) {
    this.validateId(chunkId);
    return this.withExistingCollection(collection, async (client) => {
      await this.validateChunkReferenceFields(client, collection);
      const result = await client.get({
        collection_name: collection,
        ids: [chunkId],
        output_fields: ['chunk_id', 'file_id'],
      });
      assertMilvusSuccess(result.status);
      if (!result.data.length) return null;
      const { chunk_id: storedId, file_id: fileId } = result.data[0];
      if (
        result.data.length !== 1 ||
        storedId !== chunkId ||
        typeof fileId !== 'string' ||
        !UUID.test(fileId)
      ) {
        throw new VectorStoreError(
          'Milvus returned an invalid chunk reference',
          'invalid_response',
        );
      }
      return { chunkId, fileId };
    });
  }

  async deleteChunkReference(
    collection: string,
    { chunkId, fileId }: ChunkReference,
  ) {
    this.validateId(chunkId);
    this.validateId(fileId);
    const deleted = await this.withExistingCollection(
      collection,
      async (client) => {
        await this.validateChunkReferenceFields(client, collection);
        const result = await client.delete({
          collection_name: collection,
          filter: `chunk_id == ${JSON.stringify(chunkId)} && file_id == ${JSON.stringify(fileId)}`,
        });
        assertMilvusSuccess(result.status);
        if (result.delete_cnt !== '0' && result.delete_cnt !== '1') {
          throw new VectorStoreError(
            'Milvus returned an unexpected chunk deletion count',
            'invalid_response',
          );
        }
        return result.delete_cnt === '1';
      },
    );
    return deleted ?? false;
  }

  private async validateChunkReferenceFields(
    client: MilvusClient,
    collection: string,
  ) {
    const { fields } = await this.describeStoredIndex(client, collection);
    if (
      !fields.some(
        (field) =>
          field.name === 'chunk_id' &&
          field.is_primary_key &&
          field.data_type === 'VarChar',
      ) ||
      !fields.some(
        (field) =>
          field.name === 'file_id' &&
          field.data_type === 'VarChar' &&
          !field.nullable,
      )
    ) {
      throw new VectorStoreError(
        'Milvus collection does not have FileMind chunk references',
        'schema_mismatch',
      );
    }
  }

  private async describeStoredIndex(client: MilvusClient, collection: string) {
    const described = await client.describeCollection({
      collection_name: collection,
      cache: false,
    });
    assertMilvusSuccess(described.status);
    const metadata = parseCollectionDescription(described.schema.description);
    const field = described.schema.fields.find(
      ({ name }) => name === 'embedding',
    );
    const dimensions = Number(
      field?.type_params.find(({ key }) => key === 'dim')?.value,
    );
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      !('application' in metadata) ||
      metadata.application !== 'filemind' ||
      !('schemaVersion' in metadata) ||
      ![1, 2].includes(metadata.schemaVersion as number) ||
      !('model' in metadata) ||
      typeof metadata.model !== 'string' ||
      !metadata.model.trim() ||
      !('dimensions' in metadata) ||
      metadata.dimensions !== dimensions ||
      !Number.isInteger(dimensions) ||
      dimensions < 2 ||
      dimensions > 32768 ||
      field?.data_type !== 'FloatVector' ||
      described.consistency_level !== 'Strong'
    ) {
      throw new VectorStoreError(
        'Milvus collection does not describe a FileMind vector index',
        'schema_mismatch',
      );
    }
    return {
      model: metadata.model,
      dimensions,
      fields: described.schema.fields,
    };
  }

  private async withExistingCollection<T>(
    collection: string,
    action: (client: MilvusClient) => Promise<T>,
  ): Promise<T | null> {
    assertCollectionName(collection);
    if (this.closed)
      throw new VectorStoreError('Vector store has been closed', 'unavailable');
    return this.operation(async () => {
      const client = new MilvusClient(milvusClientConfig(this.config));
      try {
        await client.connectPromise;
        const exists = await client.hasCollection({
          collection_name: collection,
        });
        assertMilvusSuccess(exists.status);
        if (!exists.value) return null;
        await this.load(client, collection);
        return await action(client);
      } finally {
        await client.closeConnection();
      }
    });
  }

  private readSettings() {
    return (this.settings ??= vectorStoreConfig(this.config));
  }

  private connection(): Promise<MilvusClient> {
    if (this.closed)
      return Promise.reject(
        new VectorStoreError('Vector store has been closed', 'unavailable'),
      );
    return (this.ready ??= this.operation(() => this.initialize()).catch(
      (error: unknown) => {
        this.ready = undefined;
        throw error;
      },
    ));
  }

  private async initialize() {
    const settings = this.readSettings();
    const client = new MilvusClient(settings.client);
    this.client = client;
    try {
      await client.connectPromise;
      const request = { collection_name: settings.collection };
      const exists = await client.hasCollection(request);
      assertMilvusSuccess(exists.status);
      if (!exists.value) {
        const created = await client.createCollection({
          ...request,
          description: settings.description,
          consistency_level: 'Strong',
          enable_dynamic_field: false,
          fields: [
            {
              name: 'chunk_id',
              data_type: DataType.VarChar,
              max_length: 36,
              is_primary_key: true,
              autoID: false,
            },
            { name: 'file_id', data_type: DataType.VarChar, max_length: 36 },
            { name: 'chunk_index', data_type: DataType.Int32 },
            {
              name: 'embedding',
              data_type: DataType.FloatVector,
              dim: settings.dimensions,
            },
            ...hybridFields,
          ],
          functions: [hybridFunction],
        });
        // Another API/worker may have created the collection concurrently.
        if (
          !['Success', 0].includes(created.error_code) ||
          (created.code !== undefined && created.code !== 0)
        ) {
          const raced = await client.hasCollection(request);
          assertMilvusSuccess(raced.status);
          if (!raced.value) assertMilvusSuccess(created);
        }
      }
      const described = await client.describeCollection({
        ...request,
        cache: false,
      });
      assertMilvusSuccess(described.status);
      const fields = described.schema.fields;
      const legacyDescription = JSON.stringify({
        application: 'filemind',
        schemaVersion: 1,
        model: settings.model,
        dimensions: settings.dimensions,
      });
      const isHybrid = described.schema.description === settings.description;
      const types = {
        chunk_id: 'VarChar',
        file_id: 'VarChar',
        chunk_index: 'Int32',
        embedding: 'FloatVector',
      };
      const embedding = fields.find((field) => field.name === 'embedding');
      const primary = fields.find((field) => field.name === 'chunk_id');
      if (
        (!isHybrid && described.schema.description !== legacyDescription) ||
        described.consistency_level !== 'Strong' ||
        fields.length !== (isHybrid ? 6 : 4) ||
        (isHybrid && !hasHybridSchema(described.schema)) ||
        Object.entries(types).some(
          ([name, type]) =>
            !fields.some(
              (field) =>
                field.name === name &&
                field.data_type === type &&
                !field.nullable,
            ),
        ) ||
        !primary?.is_primary_key ||
        primary.autoID ||
        described.schema.autoID ||
        fields.some(
          (field) => field.name !== 'chunk_id' && field.is_primary_key,
        ) ||
        ['chunk_id', 'file_id'].some(
          (name) =>
            !(
              Number(
                fields
                  .find((field) => field.name === name)
                  ?.type_params.find((param) => param.key === 'max_length')
                  ?.value,
              ) >= 36
            ),
        ) ||
        Number(
          embedding?.type_params.find((param) => param.key === 'dim')?.value,
        ) !== settings.dimensions
      ) {
        throw new VectorStoreError(
          'Milvus collection schema, model or consistency differs; choose a new MILVUS_COLLECTION and rebuild its index',
          'schema_mismatch',
        );
      }
      assertMilvusSuccess(
        await client.createIndex({
          ...request,
          field_name: 'embedding',
          index_name: 'embedding_cosine',
          index_type: 'HNSW',
          metric_type: MetricType.COSINE,
          params: { M: 16, efConstruction: 128 },
        }),
      );
      if (isHybrid) {
        assertMilvusSuccess(
          await client.createIndex({
            ...request,
            field_name: 'sparse_embedding',
            index_name: 'content_bm25',
            index_type: 'SPARSE_INVERTED_INDEX',
            metric_type: MetricType.BM25,
            params: { inverted_index_algo: 'DAAT_MAXSCORE' },
          }),
        );
      }
      await this.load(client, settings.collection);
      this.hybrid = isHybrid;
      return client;
    } catch (error) {
      await client.closeConnection().catch(() => undefined);
      this.client = undefined;
      throw error;
    }
  }

  private validateId(value: string) {
    if (typeof value !== 'string' || !UUID.test(value)) {
      throw new VectorStoreError(
        'Vector IDs must be lowercase UUIDs',
        'invalid_input',
      );
    }
  }

  private async load(client: MilvusClient, collection: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const loaded = await Promise.race([
        client.loadCollection({ collection_name: collection }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new VectorStoreError(
                  'Milvus collection loading timed out',
                  'timeout',
                  true,
                ),
              ),
            30000,
          );
        }),
      ]);
      assertMilvusSuccess(loaded);
    } finally {
      clearTimeout(timer);
    }
  }

  private validateVector(vector: readonly number[]) {
    if (
      !Array.isArray(vector) ||
      vector.length !== this.readSettings().dimensions ||
      !Array.from(vector).every(
        (value) =>
          typeof value === 'number' &&
          Number.isFinite(value) &&
          Number.isFinite(Math.fround(value)),
      ) ||
      !vector.some((value) => Math.fround(value) !== 0)
    ) {
      throw new VectorStoreError(
        'Vectors must have the configured dimension and finite, nonzero float32 values',
        'invalid_input',
      );
    }
  }

  private async operation<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof VectorStoreError) throw error;
      throw new VectorStoreError(
        'Milvus request failed; verify the server and connection configuration',
        'unavailable',
        true,
      );
    }
  }
}
