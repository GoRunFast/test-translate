if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(console.error);
}

const MODEL_CACHE_NAME = 'bergamot-models-cache-v1';

const LANGUAGES = [
  { code: 'ru', name: 'Русский' },
  { code: 'en', name: 'Английский' },
  { code: 'de', name: 'Немецкий' },
  { code: 'fr', name: 'Французский' },
  { code: 'es', name: 'Испанский' },
  { code: 'it', name: 'Итальянский' },
  { code: 'pt', name: 'Португальский' },
  { code: 'zh', name: 'Китайский' },
  { code: 'ja', name: 'Японский' },
  { code: 'ko', name: 'Корейский' },
  { code: 'ar', name: 'Арабский' },
  { code: 'tr', name: 'Турецкий' },
  { code: 'pl', name: 'Польский' },
  { code: 'uk', name: 'Украинский' },
  { code: 'cs', name: 'Чешский' },
  { code: 'nl', name: 'Нидерландский' },
  { code: 'sv', name: 'Шведский' },
  { code: 'fi', name: 'Финский' },
  { code: 'no', name: 'Норвежский' },
  { code: 'da', name: 'Датский' },
  { code: 'el', name: 'Греческий' },
  { code: 'he', name: 'Иврит' },
  { code: 'hi', name: 'Хинди' },
  { code: 'vi', name: 'Вьетнамский' },
  { code: 'id', name: 'Индонезийский' },
  { code: 'bg', name: 'Болгарский' },
  { code: 'ro', name: 'Румынский' },
  { code: 'hu', name: 'Венгерский' },
  { code: 'sr', name: 'Сербский' },
  { code: 'hr', name: 'Хорватский' },
  { code: 'sk', name: 'Словацкий' },
  { code: 'sl', name: 'Словенский' },
  { code: 'lt', name: 'Литовский' },
  { code: 'lv', name: 'Латышский' },
  { code: 'et', name: 'Эстонский' },
  { code: 'ca', name: 'Каталанский' },
  { code: 'fa', name: 'Персидский' }
];

const DIRECT_BERGAMOT_PAIRS = new Set([
  'es-pt', 'pt-es',
  ...LANGUAGES.filter((l) => l.code !== 'en').flatMap((l) => [`${l.code}-en`, `en-${l.code}`])
]);

const srcLangSelect = document.getElementById('src-lang');
const tgtLangSelect = document.getElementById('tgt-lang');
const swapBtn = document.getElementById('swap-btn');
const translateBtn = document.getElementById('translate-btn');
const stopBtn = document.getElementById('stop-btn');
const clearCacheBtn = document.getElementById('clear-cache-btn');
const inputText = document.getElementById('input-text');
const outputDiv = document.getElementById('output');
const statusDiv = document.getElementById('status');
const routeInfo = document.getElementById('route-info');
const progressWrap = document.getElementById('progress-wrap');
const progressFill = document.getElementById('progress-fill');

const offlineReadyPairs = new Set();

function setProgress(percent, text) {
  if (percent === null) {
    progressWrap.style.display = 'none';
    progressFill.style.width = '0%';
  } else {
    progressWrap.style.display = 'block';
    progressFill.style.width = `${percent}%`;
  }
  if (text) statusDiv.textContent = text;
}

async function refreshOfflineStatus() {
  offlineReadyPairs.clear();

  // 1. Предустановленные локальные модели
  for (const pair of ['en-ru', 'ru-en']) {
    const [src, tgt] = pair.split('-');
    try {
      const resp = await fetch(`./models/${pair}/model.${src}${tgt}.intgemm.alphas.bin`, { method: 'HEAD' });
      if (resp.ok && !resp.headers.get('content-type')?.includes('text/html')) {
        offlineReadyPairs.add(pair);
      }
    } catch { /* ignore */ }
  }

  // 2. Модели из Cache API
  if ('caches' in window) {
    try {
      const cache = await caches.open(MODEL_CACHE_NAME);
      const keys = await cache.keys();
      for (const req of keys) {
        const match = req.url.match(/model\.([a-z]{2})([a-z]{2})\.intgemm\.alphas\.bin/);
        if (match) {
          offlineReadyPairs.add(`${match[1]}-${match[2]}`);
        }
      }
    } catch { /* ignore */ }
  }

  const prevSrc = srcLangSelect.value || 'ru';
  const prevTgt = tgtLangSelect.value || 'en';

  srcLangSelect.innerHTML = '';
  tgtLangSelect.innerHTML = '';

  for (const lang of LANGUAGES) {
    const canSrc = lang.code === 'en' ? offlineReadyPairs.size > 0 : offlineReadyPairs.has(`${lang.code}-en`);
    const canTgt = lang.code === 'en' ? offlineReadyPairs.size > 0 : offlineReadyPairs.has(`en-${lang.code}`);
    srcLangSelect.add(new Option(`${canSrc ? '✓ ' : ''}${lang.name} (${lang.code})`, lang.code));
    tgtLangSelect.add(new Option(`${canTgt ? '✓ ' : ''}${lang.name} (${lang.code})`, lang.code));
  }

  srcLangSelect.value = prevSrc;
  tgtLangSelect.value = prevTgt;
  updateRoutePreview();
}

class BergamotClient {
  constructor() {
    this.worker = null;
    this.pending = new Map();
    this.msgId = 0;
    this.onProgress = null;
  }

  _ensureWorker() {
    if (this.worker) return;
    this.worker = new Worker('./bergamot.wrapper.js');
    this.worker.onmessage = (e) => {
      const { id, type, pair, file, percent, result, error } = e.data;
      if (type === 'progress') {
        if (this.onProgress) this.onProgress(pair, file, percent);
        return;
      }
      const req = this.pending.get(id);
      if (!req) return;
      this.pending.delete(id);
      if (error) req.reject(new Error(error));
      else req.resolve(result);
    };
    this.worker.onerror = (e) => {
      for (const [, req] of this.pending) req.reject(new Error(e.message || 'Worker error'));
      this.pending.clear();
    };
  }

  _call(type, payload) {
    this._ensureWorker();
    return new Promise((resolve, reject) => {
      const id = ++this.msgId;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  async ensureModel(from, to) {
    await this._call('loadModel', { from, to });
    offlineReadyPairs.add(`${from}-${to}`);
  }

  translateSentences(from, to, texts) {
    return this._call('translate', { from, to, texts });
  }

  clearCache() {
    return this._call('clearCache', {});
  }
}

const bergamot = new BergamotClient();
const nativeSessions = {};
let activeAbortController = null;

async function isNativePairAvailable(src, tgt) {
  if (!('Translator' in self)) return false;
  try {
    const status = await Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
    return status !== 'unavailable';
  } catch {
    return false;
  }
}

async function buildTranslationPlan(src, tgt) {
  if (src === tgt) return { engine: 'same', steps: [] };

  if (await isNativePairAvailable(src, tgt)) {
    return { engine: 'native', steps: [{ from: src, to: tgt }] };
  }
  if (src !== 'en' && tgt !== 'en' &&
      (await isNativePairAvailable(src, 'en')) &&
      (await isNativePairAvailable('en', tgt))) {
    return { engine: 'native', steps: [{ from: src, to: 'en' }, { from: 'en', to: tgt }] };
  }

  if (DIRECT_BERGAMOT_PAIRS.has(`${src}-${tgt}`)) {
    return { engine: 'bergamot', steps: [{ from: src, to: tgt }] };
  }
  if (src !== 'en' && tgt !== 'en' &&
      DIRECT_BERGAMOT_PAIRS.has(`${src}-en`) &&
      DIRECT_BERGAMOT_PAIRS.has(`en-${tgt}`)) {
    return {
      engine: 'bergamot',
      steps: [{ from: src, to: 'en' }, { from: 'en', to: tgt }]
    };
  }

  throw new Error(`Маршрут ${src} → ${tgt} не поддерживается.`);
}

async function updateRoutePreview() {
  const src = srcLangSelect.value;
  const tgt = tgtLangSelect.value;

  if (src === tgt) {
    routeInfo.textContent = 'Языки совпадают';
    return;
  }

  try {
    const plan = await buildTranslationPlan(src, tgt);
    const isAllOffline = plan.engine === 'bergamot' &&
      plan.steps.every((s) => offlineReadyPairs.has(`${s.from}-${s.to}`));

    const pathStr = plan.steps.length === 1 ? `${src} → ${tgt}` : `${src} → en → ${tgt} (мост)`;
    const statusTag = plan.engine === 'native'
      ? 'Встроенный API'
      : (isAllOffline ? '✓ Готово офлайн' : '↓ Скачается автоматически');

    routeInfo.textContent = `${pathStr} • ${statusTag}`;
  } catch (e) {
    routeInfo.textContent = e.message;
  }
}

srcLangSelect.addEventListener('change', updateRoutePreview);
tgtLangSelect.addEventListener('change', updateRoutePreview);

swapBtn.addEventListener('click', () => {
  const temp = srcLangSelect.value;
  srcLangSelect.value = tgtLangSelect.value;
  tgtLangSelect.value = temp;
  updateRoutePreview();
});

clearCacheBtn.addEventListener('click', async () => {
  try {
    await bergamot.clearCache();
    if ('caches' in window) {
      await caches.delete(MODEL_CACHE_NAME);
    }
    await refreshOfflineStatus();
    setProgress(null, 'Кэш скачанных моделей очищен.');
  } catch (e) {
    setProgress(null, `Ошибка очистки кэша: ${e.message}`);
  }
});

function parseTextBlocks(text, srcLang) {
  const segmenter = new Intl.Segmenter(srcLang, { granularity: 'sentence' });
  return text.split(/(\r?\n+)/).map((part) => {
    if (/^\r?\n+$/.test(part) || part.trim() === '') {
      return { isSeparator: true, text: part };
    }
    return {
      isSeparator: false,
      sentences: Array.from(segmenter.segment(part), (s) => s.segment.trim()).filter(Boolean)
    };
  });
}

async function executeStep(engine, step, sentences, signal) {
  if (engine === 'native') {
    const key = `${step.from}-${step.to}`;
    if (!nativeSessions[key]) {
      nativeSessions[key] = await Translator.create({
        sourceLanguage: step.from,
        targetLanguage: step.to,
        signal,
        monitor(m) {
          m.addEventListener('downloadprogress', (e) => {
            const pct = e.total ? Math.round((e.loaded / e.total) * 100) : Math.round(e.loaded * 100);
            setProgress(pct, `Загрузка системного пакета (${key}): ${pct}%`);
          });
        }
      });
    }
    const out = [];
    for (const sentence of sentences) {
      if (signal.aborted) break;
      out.push(await nativeSessions[key].translate(sentence, { signal }));
    }
    return out;
  } else {
    await bergamot.ensureModel(step.from, step.to);
    return await bergamot.translateSentences(step.from, step.to, sentences);
  }
}

translateBtn.addEventListener('click', async () => {
  const text = inputText.value;
  if (!text.trim()) return;

  const src = srcLangSelect.value;
  const tgt = tgtLangSelect.value;

  if (src === tgt) {
    outputDiv.textContent = text;
    return;
  }

  translateBtn.disabled = true;
  stopBtn.disabled = false;
  outputDiv.textContent = '';
  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;

  bergamot.onProgress = (pair, file, percent) => {
    setProgress(percent, `Автозагрузка пакета [${pair}] (${file}): ${percent}%`);
  };

  try {
    const plan = await buildTranslationPlan(src, tgt);

    for (let i = 0; i < plan.steps.length; i++) {
      if (signal.aborted) break;
      const step = plan.steps[i];
      if (plan.engine === 'bergamot' && !offlineReadyPairs.has(`${step.from}-${step.to}`)) {
        setProgress(5, `Подготовка модели ${step.from} → ${step.to} (${i + 1}/${plan.steps.length})...`);
        await bergamot.ensureModel(step.from, step.to);
      }
    }

    if (signal.aborted) {
      setProgress(null, 'Перевод остановлен.');
      return;
    }

    await refreshOfflineStatus();
    setProgress(null, 'Выполняется перевод...');

    const blocks = parseTextBlocks(text, src);
    let completedText = '';

    for (const block of blocks) {
      if (signal.aborted) break;
      if (block.isSeparator) {
        completedText += block.text;
        outputDiv.textContent = completedText;
        continue;
      }

      let currentSentences = block.sentences;
      for (let sIdx = 0; sIdx < plan.steps.length; sIdx++) {
        if (signal.aborted) break;
        const step = plan.steps[sIdx];
        if (plan.steps.length > 1) {
          statusDiv.textContent = `Перевод через мост: шаг ${sIdx + 1}/${plan.steps.length} (${step.from} → ${step.to})...`;
        }
        currentSentences = await executeStep(plan.engine, step, currentSentences, signal);
      }

      const space = completedText && !completedText.endsWith('\n') ? ' ' : '';
      completedText += space + currentSentences.join(' ');
      outputDiv.textContent = completedText;
    }

    setProgress(null, signal.aborted ? 'Перевод остановлен.' : 'Готово (модели сохранены в офлайн-кэш).');
  } catch (err) {
    const msg = !navigator.onLine
      ? 'Нет подключения к интернету для скачивания новой языковой модели.'
      : `Ошибка: ${err.message}`;
    setProgress(null, err.name === 'AbortError' ? 'Перевод остановлен.' : msg);
  } finally {
    bergamot.onProgress = null;
    translateBtn.disabled = false;
    stopBtn.disabled = true;
    activeAbortController = null;
  }
});

stopBtn.addEventListener('click', () => {
  if (activeAbortController) activeAbortController.abort();
});

refreshOfflineStatus();