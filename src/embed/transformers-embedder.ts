import { pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import type { Embedder } from './embedder.js';
import { truncateNormalize } from './vector.js';

const QUERY_PREFIX =
  'Instruct: Given a description or code of a function, component or hook, retrieve existing code that does the same job\nQuery: ';
const BATCH = 16;

/** Local ONNX embedding model through transformers.js, last-token pooled and Matryoshka-truncated. */
export class TransformersEmbedder implements Embedder {
  private constructor(
    private readonly extractor: FeatureExtractionPipeline,
    readonly dims: number,
  ) {}

  static async load(model: string, dims: number): Promise<TransformersEmbedder> {
    const extractor = await pipeline('feature-extraction', model, { dtype: 'q8' });
    return new TransformersEmbedder(extractor, dims);
  }

  private async run(texts: readonly string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      const batch = texts.slice(i, i + BATCH);
      const tensor = await this.extractor([...batch], { pooling: 'last_token', normalize: true });
      const width = tensor.dims.at(-1);
      if (width === undefined || !(tensor.data instanceof Float32Array)) {
        throw new Error('unexpected embedding output from the model');
      }
      for (let row = 0; row < batch.length; row++) {
        out.push(truncateNormalize(tensor.data.slice(row * width, (row + 1) * width), this.dims));
      }
    }
    return out;
  }

  embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    return this.run(texts);
  }

  async embedQuery(text: string): Promise<Float32Array> {
    const [v] = await this.run([QUERY_PREFIX + text]);
    if (!v) throw new Error('model returned no embedding');
    return v;
  }
}
