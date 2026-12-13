import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { MilvusClient } from '@zilliz/milvus2-sdk-node';

import { assertMilvusSuccess } from './vector-store-error.js';
import { vectorStoreConfig } from './vector-store.config.js';
import { VectorStoreService } from './vector-store.service.js';

// Use a temporary collection and synthetic vectors. No model API calls or app data.
export async function checkVectorStore(config: ConfigService) {
  const collection = `filemind_check_${randomUUID().replaceAll('-', '')}`;
  const isolated = new ConfigService({
    MILVUS_ADDRESS: config.get<string>('MILVUS_ADDRESS') ?? '127.0.0.1:19530',
    MILVUS_TOKEN: config.get<string>('MILVUS_TOKEN') ?? '',
    MILVUS_COLLECTION: collection,
    EMBEDDING_MODEL: 'filemind-vector-check',
    EMBEDDING_DIMENSIONS: '3',
  });
  const settings = vectorStoreConfig(isolated);
  const store = new VectorStoreService(isolated);
  const admin = new MilvusClient(settings.client);
  const firstFile = randomUUID();
  const secondFile = randomUUID();
  const firstChunk = randomUUID();
  const secondChunk = randomUUID();
  let owned = false;

  try {
    await admin.connectPromise;
    const existing = await admin.hasCollection({ collection_name: collection });
    assertMilvusSuccess(existing.status);
    assert.equal(
      existing.value,
      false,
      'Refusing to use an existing check collection',
    );
    owned = true;
    await store.ensureCollection();
    const first = {
      chunkId: firstChunk,
      fileId: firstFile,
      index: 0,
      vector: [1, 0, 0],
      content: '天气预报提醒出门带雨伞。',
    };
    assert.deepEqual(
      await store.upsert([
        first,
        {
          chunkId: secondChunk,
          fileId: secondFile,
          index: 1,
          vector: [0, 1, 0],
          content: '数据库索引能够加速查询。',
        },
      ]),
      { count: 2 },
    );

    const matches = await store.search([1, 0, 0], { limit: 2 });
    assert.equal(matches.length, 2);
    assert.equal(matches[0].chunkId, firstChunk);
    assert.ok(matches[0].score > 0.99);
    const filtered = await store.search([1, 0, 0], { fileId: secondFile });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].chunkId, secondChunk);

    assertMilvusSuccess(
      (await admin.flushSync({ collection_names: [collection] })).status,
    );
    const hybrid = await store.hybridSearch('数据库索引', [1, 0, 0], {
      limit: 2,
    });
    assert.equal(
      hybrid[0].chunkId,
      secondChunk,
      'BM25 should promote the Chinese keyword match above the dense-only winner',
    );
    assert.ok(Math.abs(hybrid[0].score - (1 / 61 + 1 / 62)) < 0.00001);
    const hybridScoped = await store.hybridSearch('数据库索引', [1, 0, 0], {
      fileId: firstFile,
    });
    assert.deepEqual(
      hybridScoped.map(({ chunkId }) => chunkId),
      [firstChunk],
    );
    const hybridExcluded = await store.hybridSearch('数据库索引', [1, 0, 0], {
      excludeFileIds: [secondFile],
    });
    assert.deepEqual(
      hybridExcluded.map(({ chunkId }) => chunkId),
      [firstChunk],
    );

    const reader = new VectorStoreService(config);
    const references = [
      { chunkId: firstChunk, fileId: firstFile },
      { chunkId: secondChunk, fileId: secondFile },
    ].sort((left, right) => (left.chunkId < right.chunkId ? -1 : 1));
    const firstPage = await reader.listChunkReferences(collection, 1);
    assert.deepEqual(firstPage, {
      items: [references[0]],
      nextCursor: references[0].chunkId,
    });
    assert.deepEqual(
      await reader.listChunkReferences(collection, 1, references[0].chunkId),
      { items: [references[1]], nextCursor: null },
    );
    assert.deepEqual(await reader.readStoredChunk({ ...first, collection }), {
      collection,
      model: 'filemind-vector-check',
      dimensions: 3,
      vector: first.vector,
    });

    await store.upsert([{ ...first, vector: [0, 0, 1] }]);
    const updated = await store.search([0, 0, 1], { fileId: firstFile });
    assert.equal(updated.length, 1);
    assert.equal(updated[0].chunkId, firstChunk);
    assert.ok(updated[0].score > 0.99);
    const oldVector = await store.search([1, 0, 0], { fileId: firstFile });
    assert.ok(Math.abs(oldVector[0].score) < 0.01);

    await store.deleteByFile(firstFile);
    assert.equal(await reader.readStoredChunk({ ...first, collection }), null);
    assert.deepEqual(await store.search([0, 0, 1], { fileId: firstFile }), []);
    const retained = await store.search([0, 1, 0], { fileId: secondFile });
    assert.equal(retained.length, 1);
    assert.equal(retained[0].chunkId, secondChunk);
    // An absent file is safe to delete repeatedly.
    await store.deleteByFile(firstFile);
    const secondReference = { chunkId: secondChunk, fileId: secondFile };
    assert.deepEqual(
      await reader.findChunkReference(collection, secondChunk),
      secondReference,
    );
    assert.equal(
      await reader.deleteChunkReference(collection, {
        chunkId: secondChunk,
        fileId: firstFile,
      }),
      false,
    );
    assert.deepEqual(
      await reader.findChunkReference(collection, secondChunk),
      secondReference,
    );
    assert.equal(
      await reader.deleteChunkReference(collection, secondReference),
      true,
    );
    assert.equal(
      await reader.findChunkReference(collection, secondChunk),
      null,
    );
  } finally {
    try {
      await store.onModuleDestroy();
      if (owned && /^filemind_check_[0-9a-f]{32}$/u.test(collection)) {
        const exists = await admin.hasCollection({
          collection_name: collection,
        });
        assertMilvusSuccess(exists.status);
        if (exists.value)
          assertMilvusSuccess(
            await admin.dropCollection({ collection_name: collection }),
          );
      }
    } finally {
      await admin.closeConnection();
    }
  }

  return {
    status: 'ok',
    checks: [
      'upsert',
      'cosine-search',
      'chinese-bm25-rrf',
      'file-filter',
      'read',
      'overwrite',
      'delete',
    ],
    temporaryCollectionRemoved: true,
  };
}
