import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import { EmbeddingError } from '../embeddings/embedding-error.js';
import { EmbeddingsService } from '../embeddings/embeddings.service.js';
import { IndexStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { HYBRID_RRF_K } from '../vectors/hybrid-schema.js';
import { VectorStoreError } from '../vectors/vector-store-error.js';
import { VectorStoreService } from '../vectors/vector-store.service.js';
import type { SemanticSearchQueryDto } from './dto/semantic-search-query.dto.js';

@Injectable()
export class SemanticSearchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly embeddings: EmbeddingsService,
    private readonly vectors: VectorStoreService,
  ) {}

  search(query: SemanticSearchQueryDto) {
    return this.retrieve(query, 'semantic');
  }

  hybridSearch(query: SemanticSearchQueryDto) {
    return this.retrieve(query, 'hybrid');
  }

  private async retrieve(
    query: SemanticSearchQueryDto,
    mode: 'semantic' | 'hybrid',
  ) {
    try {
      const target =
        mode === 'hybrid'
          ? await this.vectors.ensureHybridCollection()
          : await this.vectors.ensureCollection();
      const ready = {
        deletedAt: null,
        indexStatus: IndexStatus.READY,
        vectorCollection: target.collection,
      };
      const response = {
        query: query.q,
        mode,
        metric: mode === 'hybrid' ? ('RRF' as const) : ('COSINE' as const),
        ...(mode === 'hybrid'
          ? {
              fusion: {
                k: HYBRID_RRF_K,
                methods: ['BM25', 'COSINE'],
                candidateLimit: Math.max(50, query.limit),
              },
            }
          : {}),
        model: target.model,
        dimensions: target.dimensions,
        limit: query.limit,
      };
      const eligible = await this.prisma.file.findFirst({
        where: { ...ready, ...(query.fileId ? { id: query.fileId } : {}) },
        select: { id: true },
      });
      if (!eligible) return { ...response, items: [], returned: 0 };
      const hidden = await this.prisma.file.findMany({
        where: {
          vectorCollection: target.collection,
          OR: [
            { deletedAt: { not: null } },
            { indexStatus: { not: IndexStatus.READY } },
          ],
        },
        select: { id: true },
      });
      const embedded = await this.embeddings.embed([query.q]);
      if (
        embedded.model !== target.model ||
        embedded.dimensions !== target.dimensions
      ) {
        throw new EmbeddingError(
          'Query embedding does not match the vector collection',
          'invalid_response',
        );
      }
      const options = {
        limit: query.limit,
        fileId: query.fileId,
        excludeFileIds: hidden.map((file) => file.id),
      };
      const candidates =
        mode === 'hybrid'
          ? await this.vectors.hybridSearch(
              query.q,
              embedded.vectors[0],
              options,
            )
          : await this.vectors.search(embedded.vectors[0], options);
      if (!candidates.length) return { ...response, items: [], returned: 0 };
      const chunks = await this.prisma.fileChunk.findMany({
        where: {
          id: { in: candidates.map((match) => match.chunkId) },
          file: { ...ready, ...(query.fileId ? { id: query.fileId } : {}) },
        },
        select: {
          id: true,
          index: true,
          content: true,
          startOffset: true,
          endOffset: true,
          source: true,
          file: { select: { id: true, originalName: true, mimeType: true } },
        },
      });
      const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
      const items = candidates.flatMap((match) => {
        const chunk = byId.get(match.chunkId);
        if (
          !chunk ||
          chunk.file.id !== match.fileId ||
          chunk.index !== match.index
        )
          return [];
        return [
          {
            chunkId: chunk.id,
            file: chunk.file,
            index: chunk.index,
            content: chunk.content,
            startOffset: chunk.startOffset,
            endOffset: chunk.endOffset,
            source: chunk.source,
            score: match.score,
          },
        ];
      });
      return { ...response, items, returned: items.length };
    } catch (error) {
      if (
        mode === 'hybrid' &&
        error instanceof VectorStoreError &&
        error.code === 'schema_mismatch'
      ) {
        throw new ServiceUnavailableException(
          'Hybrid search requires a compatible collection; choose a new MILVUS_COLLECTION and rebuild the index',
        );
      }
      if (
        error instanceof EmbeddingError ||
        error instanceof VectorStoreError
      ) {
        throw new ServiceUnavailableException(
          `${mode === 'hybrid' ? 'Hybrid' : 'Semantic'} search is unavailable; check the embedding and vector services`,
        );
      }
      throw error;
    }
  }
}
