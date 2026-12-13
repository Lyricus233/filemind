import {
  type CollectionSchema,
  DataType,
  FunctionType,
} from '@zilliz/milvus2-sdk-node';

export const HYBRID_ANALYZER = {
  tokenizer: 'jieba',
  filter: ['lowercase', 'removepunct'],
};
export const HYBRID_TEXT_BYTES = 65535;
export const HYBRID_RRF_K = 60;

export const hybridFields = [
  {
    name: 'content',
    data_type: DataType.VarChar,
    max_length: HYBRID_TEXT_BYTES,
    enable_analyzer: true,
    analyzer_params: HYBRID_ANALYZER,
  },
  {
    name: 'sparse_embedding',
    data_type: DataType.SparseFloatVector,
    is_function_output: true,
  },
];

export const hybridFunction = {
  name: 'content_bm25',
  type: FunctionType.BM25,
  input_field_names: ['content'],
  output_field_names: ['sparse_embedding'],
  params: {},
};

export function hasHybridSchema(schema: CollectionSchema) {
  const content = schema.fields.find(({ name }) => name === 'content');
  const sparse = schema.fields.find(({ name }) => name === 'sparse_embedding');
  const parameter = (name: string) =>
    content?.type_params.find(({ key }) => key === name)?.value;
  let analyzer: unknown = parameter('analyzer_params');
  if (typeof analyzer === 'string') {
    try {
      analyzer = JSON.parse(analyzer);
    } catch {
      return false;
    }
  }
  return (
    content?.data_type === 'VarChar' &&
    !content.nullable &&
    Number(parameter('max_length')) >= HYBRID_TEXT_BYTES &&
    [true, 'true'].includes(parameter('enable_analyzer') as boolean | string) &&
    !!analyzer &&
    typeof analyzer === 'object' &&
    'tokenizer' in analyzer &&
    analyzer.tokenizer === HYBRID_ANALYZER.tokenizer &&
    'filter' in analyzer &&
    JSON.stringify(analyzer.filter) ===
      JSON.stringify(HYBRID_ANALYZER.filter) &&
    sparse?.data_type === 'SparseFloatVector' &&
    sparse.is_function_output &&
    !sparse.nullable &&
    schema.functions?.some(
      (fn) =>
        (fn.type === FunctionType.BM25 || fn.type === 'BM25') &&
        JSON.stringify(fn.input_field_names) === '["content"]' &&
        JSON.stringify(fn.output_field_names) === '["sparse_embedding"]',
    ) === true
  );
}
