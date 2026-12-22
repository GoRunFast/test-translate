// bergamot.wrapper.js — поддержка автоскачивания, Cache API и всех пар Bergamot

const MODEL_CACHE_NAME = 'bergamot-models-cache-v1';
const REMOTE_BASE = 'https://huggingface.co/midudev/firefox-translations/resolve/main';

let wasmModule = null;
let service = null;
const loadedModels = new Map();
let lastAbortId = 0;

self.Module = {
  locateFile(path) {
    if (path.endsWith('.wasm')) return './lib/bergamot-translator-worker.wasm';
    return './lib/' + path;
  },
  instantiateWasm(imports, successCallback) {
    let instanceExports = null;

    imports.wasm_gemm = new Proxy({}, {
      get(_, prop) {
        return (...args) => {
          if (!instanceExports) return 0;
          const map = {
            int8_prepare_a: instanceExports.int8PrepareAFallback,
            int8_prepare_b: instanceExports.int8PrepareBFallback,
            int8_prepare_b_from_transposed: instanceExports.int8PrepareBFromTransposedFallback,
            int8_prepare_b_from_quantized_transposed: instanceExports.int8PrepareBFromQuantizedTransposedFallback,
            int8_prepare_bias: instanceExports.int8PrepareBiasFallback,
            int8_multiply_and_add_bias: instanceExports.int8MultiplyAndAddBiasFallback,
            int8_select_columns_of_b: instanceExports.int8SelectColumnsOfBFallback,
          };
          return map[prop] ? map[prop](...args) : 0;
        };
      }
    });

    fetch('./lib/bergamot-translator-worker.wasm')
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status} при загрузке .wasm`);
        return resp.arrayBuffer();
      })
      .then((bytes) => WebAssembly.instantiate(bytes, imports))
      .then((result) => {
        instanceExports = result.instance.exports;
        successCallback(result.instance, result.module);
      })
      .catch((err) => console.error('Ошибка Bergamot WASM:', err));

    return {};
  }
};

importScripts('./lib/bergamot-translator-worker.js');

const readyPromise = new Promise((resolve) => {
  if (self.Module.calledRun) {
    wasmModule = self.Module;
    resolve();
  } else {
    const prevInit = self.Module.onRuntimeInitialized;
    self.Module.onRuntimeInitialized = () => {
      if (prevInit) prevInit();
      wasmModule = self.Module;
      resolve();
    };
  }
});

function looksLikeHtml(response) {
  const ct = response.headers.get('content-type') || '';
  return ct.includes('text/html');
}

/**
 * Умная загрузка файла модели с проверкой 3 источников:
 * 1. Локальная папка ./models/{pair}/{filename}
 * 2. Офлайн-кэш браузера (Cache API)
 * 3. Автоскачивание с Hugging Face с сохранением в Cache API
 */
async function fetchModelBinary(pairFolder, filename, onProgress) {
  const localUrl = `./models/${pairFolder}/${filename}`;
  const remoteUrl = `${REMOTE_BASE}/${pairFolder}/${filename}`;

  // 1. Локальная папка ./models/
  try {
    const localResp = await fetch(localUrl);
    if (localResp.ok && !looksLikeHtml(localResp)) {
      const buf = await localResp.arrayBuffer();
      if (buf.byteLength > 1000) {
        if (onProgress) onProgress(filename, 100);
        return new Uint8Array(buf);
      }
    }
  } catch { /* идём дальше */ }

  // 2. Cache API
  const cache = await caches.open(MODEL_CACHE_NAME);
  const cachedResp = await cache.match(remoteUrl);
  if (cachedResp) {
    const buf = await cachedResp.arrayBuffer();
    if (buf.byteLength > 1000) {
      if (onProgress) onProgress(filename, 100);
      return new Uint8Array(buf);
    }
  }

  // 3. Скачивание из сети
  const netResp = await fetch(remoteUrl, { cache: 'no-store' });
  if (!netResp.ok) {
    throw new Error(`Файл ${pairFolder}/${filename} не найден на сервере (HTTP ${netResp.status})`);
  }
  if (looksLikeHtml(netResp)) {
    throw new Error(`Сервер вернул HTML вместо файла ${pairFolder}/${filename}`);
  }

  const total = Number(netResp.headers.get('content-length')) || 0;
  const reader = netResp.body.getReader();
  const chunks = [];
  let received = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (onProgress && total > 0) {
      onProgress(filename, Math.round((received / total) * 100));
    }
  }

  const fullBytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    fullBytes.set(chunk, offset);
    offset += chunk.length;
  }

  await cache.put(remoteUrl, new Response(fullBytes, {
    headers: { 'Content-Type': 'application/octet-stream' }
  }));

  if (onProgress) onProgress(filename, 100);
  return fullBytes;
}

function toAlignedMemory(bytes) {
  const alignedMem = new wasmModule.AlignedMemory(bytes.byteLength, 256);
  alignedMem.getByteArrayView().set(bytes);
  return alignedMem;
}

async function ensureModelLoaded(from, to) {
  const key = `${from}-${to}`;
  const compact = `${from}${to}`;
  if (loadedModels.has(key)) return loadedModels.get(key);

  await readyPromise;

  if (!service) {
    service = new wasmModule.BlockingService({ cacheSize: 2000 });
  }

  // Агрегируем прогресс по всем файлам модели
  const fileProgress = new Map();
  const reportProgress = (file, percent) => {
    fileProgress.set(file, percent);
    const vals = Array.from(fileProgress.values());
    const avg = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
    self.postMessage({ type: 'progress', pair: key, file, percent: avg });
  };

  const [modelBytes, lexBytes] = await Promise.all([
    fetchModelBinary(key, `model.${compact}.intgemm.alphas.bin`, reportProgress),
    fetchModelBinary(key, `lex.50.50.${compact}.s2t.bin`, reportProgress),
  ]);

  const vocabs = new wasmModule.AlignedMemoryList();
  try {
    const sharedVocab = await fetchModelBinary(key, `vocab.${compact}.spm`, reportProgress);
    vocabs.push_back(toAlignedMemory(sharedVocab));
  } catch {
    const [srcVocab, trgVocab] = await Promise.all([
      fetchModelBinary(key, `srcvocab.${compact}.spm`, reportProgress),
      fetchModelBinary(key, `trgvocab.${compact}.spm`, reportProgress),
    ]);
    vocabs.push_back(toAlignedMemory(srcVocab));
    vocabs.push_back(toAlignedMemory(trgVocab));
  }

  const configYaml = [
    'beam-size: 1',
    'normalize: 1.0',
    'word-penalty: 0',
    'max-length-break: 128',
    'mini-batch-words: 1024',
    'workspace: 128',
    'max-length-factor: 2.0',
    'skip-cost: true',
    'cpu-threads: 0',
    'quiet: true',
    'quiet-translation: true',
    'gemm-precision: int8shiftAlphaAll',
    'alignment: soft',
  ].join('\n');

  const model = new wasmModule.TranslationModel(
    configYaml,
    toAlignedMemory(modelBytes),
    toAlignedMemory(lexBytes),
    vocabs,
    null
  );

  loadedModels.set(key, model);
  return model;
}

function runTranslation(model, texts) {
  const vecTexts = new wasmModule.VectorString();
  const vecOptions = new wasmModule.VectorResponseOptions();
  let responses = null;

  try {
    for (let i = 0; i < texts.length; i++) {
      vecTexts.push_back(texts[i]);
      vecOptions.push_back({ qualityScores: false, alignment: false, html: false });
    }

    responses = service.translate(model, vecTexts, vecOptions);
    const results = [];
    for (let i = 0; i < responses.size(); i++) {
      results.push(responses.get(i).getTranslatedText());
    }
    return results;
  } finally {
    try { vecTexts.delete(); } catch {}
    try { vecOptions.delete(); } catch {}
    if (responses) { try { responses.delete(); } catch {} }
  }
}

self.onmessage = async (event) => {
  const { id, type, from, to, texts } = event.data;

  try {
    if (type === 'abort') {
      lastAbortId = id;
      self.postMessage({ id, result: true });
      return;
    }

    if (type === 'clearCache') {
      loadedModels.clear();
      if ('caches' in self) {
        await caches.delete(MODEL_CACHE_NAME);
      }
      self.postMessage({ id, result: true });
      return;
    }

    if (type === 'loadModel') {
      await ensureModelLoaded(from, to);
      self.postMessage({ id, result: true });
    } else if (type === 'translate') {
      const model = await ensureModelLoaded(from, to);
      const translated = runTranslation(model, texts);
      self.postMessage({ id, result: translated });
    }
  } catch (err) {
    self.postMessage({ id, error: err.message || String(err) });
  }
};