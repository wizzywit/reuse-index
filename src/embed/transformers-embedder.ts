import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from '@huggingface/transformers';
import type { Embedder } from './embedder.js';
import { truncateNormalize } from './vector.js';

const QUERY_PREFIX =
  'Instruct: Given a description or code of a function, component or hook, retrieve existing code that does the same job\nQuery: ';

/** The part of a transformers.js feature-extraction pipeline this embedder uses. */
export type ExtractorLike = (
  texts: string[],
  options: { pooling: 'last_token'; normalize: boolean },
) => Promise<{ dims: number[]; data: unknown }>;

/** Where the model is kept: shared by every repo, and outside node_modules, which reinstalling empties. */
export function modelCacheDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (env['REUSE_INDEX_MODELS']) return path.resolve(env['REUSE_INDEX_MODELS']);
  const fallback =
    platform === 'darwin' ? path.join(home, 'Library/Caches') : platform === 'win32' ? (env['LOCALAPPDATA'] ?? path.join(home, 'AppData/Local')) : path.join(home, '.cache');
  return path.join(env['XDG_CACHE_HOME'] ?? fallback, 'reuse-index/models');
}

interface DownloadEvent {
  status: string;
  loaded?: number;
  total?: number;
}

/** Describes a download in steps of 10%. */
export function downloadProgress(write: (line: string) => void): (event: DownloadEvent) => void {
  let shown = -1;
  return ({ status, loaded = 0, total = 0 }) => {
    if (status !== 'progress_total' || total === 0 || (shown < 0 && loaded >= total)) return;
    const step = Math.floor((loaded / total) * 10);
    if (step <= shown) return;
    shown = step;
    write(`Downloading the embedding model, once per computer (${Math.round(total / 1e6)} MB): ${step * 10}%`);
  };
}

/** Local ONNX embedding model through transformers.js, last-token pooled and Matryoshka-truncated. */
export class TransformersEmbedder implements Embedder {
  constructor(
    private readonly extractor: ExtractorLike,
    readonly dims: number,
  ) {}

  static async load(model: string, dims: number, onProgress?: (line: string) => void): Promise<TransformersEmbedder> {
    const cacheDir = modelCacheDir(process.env, process.platform, homedir());
    // Reading the files from disk reports progress too.
    const isDownload = !existsSync(path.join(cacheDir, model, 'onnx'));
    const extractor: ExtractorLike = await pipeline('feature-extraction', model, {
      dtype: 'q8',
      cache_dir: cacheDir,
      ...(onProgress && isDownload ? { progress_callback: downloadProgress(onProgress) } : {}),
    });
    return new TransformersEmbedder(extractor, dims);
  }

  /** One text per call: q8 quantizes a batch as a whole, so a text's vector would depend on its neighbours. */
  private async run(texts: readonly string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (const text of texts) {
      const tensor = await this.extractor([text], { pooling: 'last_token', normalize: true });
      const width = tensor.dims.at(-1);
      if (width === undefined || !(tensor.data instanceof Float32Array)) {
        throw new Error('unexpected embedding output from the model');
      }
      out.push(truncateNormalize(tensor.data.slice(0, width), this.dims));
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
